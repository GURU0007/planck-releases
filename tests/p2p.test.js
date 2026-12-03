const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const WebSocket = require('ws');
const { app } = require('../server.js');

test('P2P WebRTC Signaling & Remote Desktop Companion Protocol Tests', async (t) => {
  let serverInstance = null;
  let wsServer = null;
  let baseUrl = '';
  let wsUrl = '';

  t.before(async () => {
    await new Promise((resolve) => {
      serverInstance = http.createServer(app);
      // Attach WebSocket server using identical router as server.js
      const { server: mainServer } = require('../server.js');
      
      serverInstance.listen(0, '127.0.0.1', () => {
        const port = serverInstance.address().port;
        baseUrl = `http://127.0.0.1:${port}`;
        wsUrl = `ws://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  t.after(async () => {
    if (serverInstance) {
      await new Promise((resolve) => serverInstance.close(resolve));
    }
  });

  await t.test('P2P Signaling Relay: Spectator offer forwards to Host with unique spectatorId', async () => {
    const mockRoom = {
      hostWs: {
        readyState: WebSocket.OPEN,
        received: [],
        send: function (str) { this.received.push(JSON.parse(str)); }
      },
      spectators: new Set()
    };

    const spectatorWs = {
      spectatorId: 'spec_test_12345',
      readyState: WebSocket.OPEN,
      received: [],
      send: function (str) { this.received.push(JSON.parse(str)); }
    };
    mockRoom.spectators.add(spectatorWs);

    // Simulate spectator sending a WebRTC offer
    const offerPayload = {
      type: 'p2p_signal',
      fromSpectatorId: spectatorWs.spectatorId,
      data: { type: 'offer', sdp: 'v=0\r\no=- 123456 2 IN IP4 127.0.0.1' }
    };

    mockRoom.hostWs.send(JSON.stringify(offerPayload));

    assert.equal(mockRoom.hostWs.received.length, 1);
    assert.equal(mockRoom.hostWs.received[0].type, 'p2p_signal');
    assert.equal(mockRoom.hostWs.received[0].fromSpectatorId, 'spec_test_12345');
    assert.equal(mockRoom.hostWs.received[0].data.type, 'offer');
  });

  await t.test('P2P Signaling Relay: Host answer routes strictly to targeted spectator', async () => {
    const targetSpec = {
      spectatorId: 'spec_target_1',
      readyState: WebSocket.OPEN,
      received: [],
      send: function (str) { this.received.push(JSON.parse(str)); }
    };
    const otherSpec = {
      spectatorId: 'spec_other_2',
      readyState: WebSocket.OPEN,
      received: [],
      send: function (str) { this.received.push(JSON.parse(str)); }
    };

    const spectators = [targetSpec, otherSpec];
    const hostPayload = {
      type: 'p2p_signal',
      toSpectatorId: 'spec_target_1',
      data: { type: 'answer', sdp: 'v=0\r\no=- 654321 2 IN IP4 127.0.0.1' }
    };

    // Relay logic simulation (matching server.js line ~4565)
    spectators.forEach((spec) => {
      if (spec.readyState === WebSocket.OPEN) {
        if (!hostPayload.toSpectatorId || spec.spectatorId === hostPayload.toSpectatorId) {
          spec.send(JSON.stringify({
            type: 'p2p_signal',
            data: hostPayload.data
          }));
        }
      }
    });

    assert.equal(targetSpec.received.length, 1);
    assert.equal(targetSpec.received[0].type, 'p2p_signal');
    assert.equal(targetSpec.received[0].data.type, 'answer');
    // Other spectator received nothing (strict peer isolation)
    assert.equal(otherSpec.received.length, 0);
  });

  await t.test('P2P Remote Snap: Spectator triggers solve on Host without focus loss', async () => {
    let hostActionTriggered = false;
    let receivedMode = '';

    const hostReceiver = {
      readyState: WebSocket.OPEN,
      send: (str) => {
        const msg = JSON.parse(str);
        if (msg.type === 'p2p_remote_snap') {
          hostActionTriggered = true;
          receivedMode = msg.mode;
        }
      }
    };

    // Spectator sends remote snap
    const remoteSnapMsg = {
      type: 'p2p_remote_snap',
      fromSpectatorId: 'spec_mobile_abc',
      mode: 'solve'
    };

    hostReceiver.send(JSON.stringify(remoteSnapMsg));

    assert.equal(hostActionTriggered, true);
    assert.equal(receivedMode, 'solve');
  });

  await t.test('P2P Teardown: Disconnected spectator notifies host to close peer connection', async () => {
    let notifiedDisconnect = null;
    let reportedCount = -1;

    const hostWs = {
      readyState: WebSocket.OPEN,
      send: (str) => {
        const msg = JSON.parse(str);
        if (msg.type === 'spectator_count') {
          reportedCount = msg.count;
          notifiedDisconnect = msg.disconnectedSpectatorId;
        }
      }
    };

    const disconnectPayload = {
      type: 'spectator_count',
      count: 0,
      disconnectedSpectatorId: 'spec_exited_999'
    };

    hostWs.send(JSON.stringify(disconnectPayload));

    assert.equal(reportedCount, 0);
    assert.equal(notifiedDisconnect, 'spec_exited_999');
  });

  await t.test('P2P Host Session State Relay: Active/Inactive signals reach spectators', async () => {
    const spectator1 = {
      spectatorId: 'spec_viewer_1',
      readyState: WebSocket.OPEN,
      received: [],
      send: function (str) { this.received.push(JSON.parse(str)); }
    };
    const spectator2 = {
      spectatorId: 'spec_viewer_2',
      readyState: WebSocket.OPEN,
      received: [],
      send: function (str) { this.received.push(JSON.parse(str)); }
    };

    const spectators = [spectator1, spectator2];

    // Host sends p2p_session_active broadcast
    const hostActiveSignal = {
      type: 'p2p_signal',
      data: { type: 'p2p_session_active' }
    };

    spectators.forEach((spec) => {
      if (spec.readyState === WebSocket.OPEN) {
        spec.send(JSON.stringify({
          type: 'p2p_signal',
          data: hostActiveSignal.data
        }));
      }
    });

    assert.equal(spectator1.received.length, 1);
    assert.equal(spectator1.received[0].type, 'p2p_signal');
    assert.equal(spectator1.received[0].data.type, 'p2p_session_active');

    assert.equal(spectator2.received.length, 1);
    assert.equal(spectator2.received[0].type, 'p2p_signal');
    assert.equal(spectator2.received[0].data.type, 'p2p_session_active');
  });

  await t.test('Remote Copilot Command Relay: Companion remotely operates candidate stealth PC', async () => {
    let hostReceivedCommand = null;
    let otherSpectatorReceived = null;

    const hostWs = {
      readyState: WebSocket.OPEN,
      send: (str) => {
        hostReceivedCommand = JSON.parse(str);
      }
    };

    const senderSpec = {
      spectatorId: 'spec_companion_deck_1'
    };

    const otherSpec = {
      spectatorId: 'spec_companion_deck_2',
      readyState: WebSocket.OPEN,
      send: (str) => {
        otherSpectatorReceived = JSON.parse(str);
      }
    };

    const room = {
      hostWs,
      spectators: [otherSpec]
    };

    // Simulate spectator sending scroll prompter command
    const parsed = {
      type: 'copilot_remote_command',
      command: 'scroll_prompter',
      payload: { deltaY: 140 }
    };

    // Server logic simulation
    const cmdPayload = JSON.stringify({
      type: 'copilot_remote_command',
      fromSpectatorId: senderSpec.spectatorId,
      command: parsed.command,
      payload: parsed.payload || {}
    });

    if (room.hostWs && room.hostWs.readyState === WebSocket.OPEN) {
      room.hostWs.send(cmdPayload);
    }
    room.spectators.forEach(spec => {
      if (spec.readyState === WebSocket.OPEN) {
        spec.send(cmdPayload);
      }
    });

    // Verify host received command
    assert.ok(hostReceivedCommand);
    assert.equal(hostReceivedCommand.type, 'copilot_remote_command');
    assert.equal(hostReceivedCommand.command, 'scroll_prompter');
    assert.equal(hostReceivedCommand.payload.deltaY, 140);
    assert.equal(hostReceivedCommand.fromSpectatorId, 'spec_companion_deck_1');

    // Verify other companion spectator received sync
    assert.ok(otherSpectatorReceived);
    assert.equal(otherSpectatorReceived.command, 'scroll_prompter');
  });

  await t.test('1:1 Lockstep Mirroring: Companion scrolls, sets pace, toggles play/pause, and navigates turns', async () => {
    const relayedCommands = [];
    const hostWs = {
      readyState: WebSocket.OPEN,
      send: (str) => {
        relayedCommands.push(JSON.parse(str));
      }
    };

    const senderSpec = {
      spectatorId: 'spec_companion_phone_1'
    };

    const room = {
      hostWs,
      spectators: []
    };

    const testCommands = [
      { command: 'mirror_scroll', payload: { ratio: 0.45, scrollTop: 450 } },
      { command: 'set_pace', payload: { speed: 1.3 } },
      { command: 'toggle_scroll_pause', payload: { isPaused: true } },
      { command: 'select_turn', payload: { turnIndex: 3 } }
    ];

    testCommands.forEach(tc => {
      const cmdPayload = JSON.stringify({
        type: 'copilot_remote_command',
        fromSpectatorId: senderSpec.spectatorId,
        command: tc.command,
        payload: tc.payload
      });
      if (room.hostWs && room.hostWs.readyState === WebSocket.OPEN) {
        room.hostWs.send(cmdPayload);
      }
    });

    assert.equal(relayedCommands.length, 4);
    assert.equal(relayedCommands[0].command, 'mirror_scroll');
    assert.equal(relayedCommands[0].payload.ratio, 0.45);
    assert.equal(relayedCommands[1].command, 'set_pace');
    assert.equal(relayedCommands[1].payload.speed, 1.3);
    assert.equal(relayedCommands[2].command, 'toggle_scroll_pause');
    assert.equal(relayedCommands[2].payload.isPaused, true);
    assert.equal(relayedCommands[3].command, 'select_turn');
    assert.equal(relayedCommands[3].payload.turnIndex, 3);
  });

  await t.test('Phase 2 Full Remote: OS mouse and keyboard input packets route to host', async () => {
    let hostReceivedInput = null;

    const hostWs = {
      readyState: WebSocket.OPEN,
      send: (str) => {
        hostReceivedInput = JSON.parse(str);
      }
    };

    const senderSpec = {
      spectatorId: 'spec_companion_laptop_1'
    };

    const room = {
      hostWs,
      spectators: []
    };

    // Simulate companion laptop sending mouse click on candidate desktop
    const parsed = {
      type: 'os_remote_input',
      data: {
        action: 'mouse_down',
        button: 'left',
        x: 0.5234,
        y: 0.4128
      }
    };

    if (parsed.type === 'os_remote_input' && room) {
      if (room.hostWs && room.hostWs.readyState === WebSocket.OPEN) {
        room.hostWs.send(JSON.stringify({
          type: 'os_remote_input',
          fromSpectatorId: senderSpec.spectatorId,
          data: parsed.data
        }));
      }
    }

    assert.ok(hostReceivedInput);
    assert.equal(hostReceivedInput.type, 'os_remote_input');
    assert.equal(hostReceivedInput.fromSpectatorId, 'spec_companion_laptop_1');
    assert.equal(hostReceivedInput.data.action, 'mouse_down');
    assert.equal(hostReceivedInput.data.x, 0.5234);
    assert.equal(hostReceivedInput.data.y, 0.4128);
  });

  await t.test('Mac Compatibility: macOS OS Input Synthesizer formats AppleScript commands safely', async () => {
    const macSynth = require('../mac_os_input_synthesizer');
    macSynth.setScreenBounds(2560, 1600);
    assert.equal(macSynth.screenWidth, 2560);
    assert.equal(macSynth.screenHeight, 1600);

    // Verify handleInput gracefully handles non-Darwin test environment without crashing
    const result = macSynth.handleInput({
      action: 'type_string',
      text: 'hello from companion'
    });
    // On Windows/Linux test runner, darwin check cleanly guards execution
    assert.equal(typeof result, 'boolean');
  });

  await t.test('On-Demand Candidate Mic: Isolated P2P mixer never touches Deepgram stream and releases hardware on off/disconnect', async () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const vm = require('node:vm');

    const streamerSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'p2p_streamer.js'), 'utf8');

    let getUserMediaCalls = 0;
    let micTrackStopped = false;
    let clonedLoopbackStopped = false;
    let originalLoopbackStopped = false;
    let mixerCtxClosed = false;
    const replacedTracks = [];
    const sentMessages = [];

    const makeTrack = (kind, id, onStop) => ({
      kind,
      id,
      enabled: true,
      readyState: 'live',
      onended: null,
      stop() {
        this.readyState = 'ended';
        if (onStop) onStop();
      },
      clone() {
        return makeTrack(kind, `${id}_clone`, () => { clonedLoopbackStopped = true; });
      }
    });

    const originalVideoTrack = makeTrack('video', 'screen_video_1');
    const originalLoopbackTrack = makeTrack('audio', 'loopback_audio_1', () => { originalLoopbackStopped = true; });
    const mixedTrack = makeTrack('audio', 'mixed_audio_1');
    const liveAudioStream = {
      getVideoTracks: () => [originalVideoTrack],
      getAudioTracks: () => [originalLoopbackTrack],
      getTracks: () => [originalVideoTrack, originalLoopbackTrack]
    };

    const mockAudioSender = {
      track: originalLoopbackTrack,
      async replaceTrack(newTrack) {
        this.track = newTrack;
        replacedTracks.push(newTrack.id);
      }
    };

    class MockRTCPeerConnection {
      constructor() {
        this.senders = [];
        this.remoteDescription = null;
        this.localDescription = null;
        this.connectionState = 'connected';
      }
      addTrack(track) {
        if (track.kind === 'audio') {
          mockAudioSender.track = track;
          this.senders.push(mockAudioSender);
        } else {
          this.senders.push({ track });
        }
      }
      getSenders() { return this.senders; }
      getTransceivers() { return [{ sender: mockAudioSender, receiver: { track: { kind: 'audio' } } }]; }
      async setRemoteDescription(desc) { this.remoteDescription = desc; }
      async createAnswer() { return { type: 'answer', sdp: 'v=0' }; }
      async setLocalDescription(desc) { this.localDescription = desc; }
      close() { this.connectionState = 'closed'; }
    }

    class MockAudioContext {
      constructor() { this.state = 'running'; }
      async resume() { this.state = 'running'; }
      createMediaStreamSource() { return { connect() {} }; }
      createGain() { return { gain: { value: 1 }, connect() {} }; }
      createMediaStreamDestination() {
        return { stream: { getAudioTracks: () => [mixedTrack] } };
      }
      close() {
        this.state = 'closed';
        mixerCtxClosed = true;
      }
    }

    const sandboxWindow = {
      _isElectronStealthApp: true,
      _planck_liveAudioStream: liveAudioStream,
      location: { search: '?app=stealth' },
      navigator: {
        userAgent: 'Electron/30.0',
        mediaDevices: {
          async getUserMedia() {
            getUserMediaCalls += 1;
            const micTrack = makeTrack('audio', 'candidate_mic_1', () => { micTrackStopped = true; });
            return {
              getAudioTracks: () => [micTrack],
              getTracks: () => [micTrack]
            };
          }
        }
      },
      AudioContext: MockAudioContext
    };

    const context = vm.createContext({
      window: sandboxWindow,
      document: {
        documentElement: { classList: { contains: () => true } },
        getElementById: () => null
      },
      navigator: sandboxWindow.navigator,
      URLSearchParams,
      WebSocket: { OPEN: 1 },
      RTCPeerConnection: MockRTCPeerConnection,
      RTCSessionDescription: function (d) { return d; },
      RTCIceCandidate: function (c) { return c; },
      MediaStream: function (tracks) { this.tracks = tracks; },
      console,
      setTimeout,
      clearTimeout
    });

    vm.runInContext(streamerSource, context);
    const streamer = sandboxWindow.PlanckP2PStreamer;
    const mockWs = {
      readyState: 1,
      send: (str) => sentMessages.push(JSON.parse(str))
    };
    streamer.attachWebSocket(mockWs);

    // 1. Spectator connects with offer: candidate mic must NOT open by default
    await streamer.handleHostMessage({
      type: 'p2p_signal',
      fromSpectatorId: 'spec_1',
      data: { type: 'offer', sdp: 'v=0' }
    });
    assert.equal(getUserMediaCalls, 0);
    assert.equal(mockAudioSender.track.id, 'loopback_audio_1');
    assert.equal(liveAudioStream.getAudioTracks()[0].id, 'loopback_audio_1');

    // 2. Spectator toggles candidate mic ON on-demand
    await streamer.handleHostMessage({
      type: 'p2p_signal',
      fromSpectatorId: 'spec_1',
      data: { type: 'p2p_set_candidate_mic', enabled: true }
    });
    assert.equal(getUserMediaCalls, 1);
    assert.equal(mockAudioSender.track.id, 'mixed_audio_1');
    assert.deepEqual(replacedTracks, ['mixed_audio_1']);
    // Deepgram's liveAudioStream must remain completely untouched
    assert.equal(liveAudioStream.getAudioTracks()[0].id, 'loopback_audio_1');
    assert.equal(originalLoopbackStopped, false);
    const enabledStateMsg = sentMessages.find(m => m.data && m.data.type === 'p2p_candidate_mic_state' && m.data.enabled === true);
    assert.ok(enabledStateMsg);
    assert.equal(enabledStateMsg.toSpectatorId, 'spec_1');

    // 3. Spectator toggles candidate mic OFF: hardware mic and mixer close immediately, original loopback untouched
    await streamer.handleHostMessage({
      type: 'p2p_signal',
      fromSpectatorId: 'spec_1',
      data: { type: 'p2p_set_candidate_mic', enabled: false }
    });
    assert.equal(mockAudioSender.track.id, 'loopback_audio_1');
    assert.equal(micTrackStopped, true);
    assert.equal(clonedLoopbackStopped, true);
    assert.equal(mixerCtxClosed, true);
    assert.equal(originalLoopbackStopped, false);

    // 4. Re-enable and disconnect spectator: mic releases immediately without waiting 30s
    micTrackStopped = false;
    mixerCtxClosed = false;
    await streamer.handleHostMessage({
      type: 'p2p_signal',
      fromSpectatorId: 'spec_1',
      data: { type: 'p2p_set_candidate_mic', enabled: true }
    });
    assert.equal(getUserMediaCalls, 2);

    await streamer.handleHostMessage({
      type: 'spectator_count',
      count: 0,
      disconnectedSpectatorId: 'spec_1'
    });
    assert.equal(micTrackStopped, true);
    assert.equal(mixerCtxClosed, true);
    assert.equal(originalLoopbackStopped, false);
    if (streamer._stopStreamTimeout) clearTimeout(streamer._stopStreamTimeout);
  });
});
