/* The Mind Net - js/network.js (v0.3.0)
 * Abstraktionsschicht fuer PeerJS (WebRTC) und lokalen BroadcastChannel-Mock-Modus.
 * Kontinuierlicher Clock-Sync (5 Initial-Pings + 30-s-Auto-Refresh, Median-Offset),
 * Reconnect-Unterstuetzung (Signaling-Reconnect & Test-Disconnect).
 */
(function (global) {
  "use strict";

  const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // ohne 0/O und 1/I
  const PEER_PREFIX = "themindnet-v1-";
  const MOCK_CHANNEL_PREFIX = "the-mind-net-mock-";
  const SYNC_BURST_COUNT = 5;
  const SYNC_BURST_SPACING_MS = 120;
  const SYNC_REFRESH_INTERVAL_MS = 30000;
  const CONNECT_TIMEOUT_MS = 10000;

  function generateRoomCode(length) {
    const len = length || 4;
    let out = "";
    if (global.crypto && global.crypto.getRandomValues) {
      const buf = new Uint8Array(len);
      global.crypto.getRandomValues(buf);
      for (let i = 0; i < len; i++) {
        out += CODE_ALPHABET[buf[i] % CODE_ALPHABET.length];
      }
      return out;
    }
    for (let i = 0; i < len; i++) {
      out += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
    }
    return out;
  }

  function sanitizeRoomCode(raw) {
    return String(raw || "")
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "")
      .slice(0, 4);
  }

  function generateClientId() {
    const rand = Math.random().toString(36).slice(2, 8);
    return "c-" + Date.now().toString(36) + "-" + rand;
  }

  function median(values) {
    if (!values || values.length === 0) return null;
    const sorted = values.slice().sort(function (a, b) { return a - b; });
    const mid = Math.floor(sorted.length / 2);
    if (sorted.length % 2 === 1) return sorted[mid];
    return (sorted[mid - 1] + sorted[mid]) / 2;
  }

  function isValidMessage(msg) {
    return msg !== null && typeof msg === "object" && typeof msg.type === "string";
  }

  function mapPeerError(err) {
    const type = err && err.type ? err.type : "";
    switch (type) {
      case "unavailable-id":
        return "Dieser Raum-Code ist auf dem PeerJS-Server bereits belegt. Bitte erneut versuchen.";
      case "peer-unavailable":
        return "Raum/Host nicht gefunden. Code prüfen oder sicherstellen, dass der Host-Tab offen ist.";
      case "network":
      case "socket-error":
      case "socket-closed":
        return "Verbindung zum PeerJS-Signaling-Server fehlgeschlagen. Ohne Internet nutze den Lokal-Mock-Modus.";
      case "browser-incompatible":
        return "Dieser Browser unterstützt kein WebRTC für PeerJS.";
      case "ssl-unavailable":
        return "SSL/HTTPS für WebRTC nicht verfügbar.";
      default:
        return (err && err.message) ? "PeerJS-Fehler: " + err.message : "Unbekannter Netzwerkfehler.";
    }
  }

  /* ------------------------------
   * Clock-Sync Manager (Client)
   * ------------------------------ */
  class ClockSyncManager {
    constructor(sendPingFn, onUpdateFn) {
      this.sendPingFn = sendPingFn;
      this.onUpdateFn = onUpdateFn;
      this.seq = 0;
      this.pending = new Map();
      this.burstSamples = [];
      this.offsetMs = 0;
      this.rttMs = null;
      this.sampleCount = 0;
      this.lastSyncAt = null;
      this.nextSyncAt = null;
      this.running = false;
      this.activeBurst = false;
      this._burstTimers = [];
      this._intervalId = null;
    }

    start() {
      this.stop();
      this.running = true;
      this.triggerBurst();
      this._intervalId = global.setInterval(() => {
        if (this.running) this.triggerBurst();
      }, SYNC_REFRESH_INTERVAL_MS);
    }

    stop() {
      this.running = false;
      this.activeBurst = false;
      this._burstTimers.forEach((id) => global.clearTimeout(id));
      this._burstTimers = [];
      if (this._intervalId !== null) {
        global.clearInterval(this._intervalId);
        this._intervalId = null;
      }
      this.pending.clear();
      this.nextSyncAt = null;
    }

    triggerBurst() {
      if (!this.running) return;
      this._burstTimers.forEach((id) => global.clearTimeout(id));
      this._burstTimers = [];
      this.burstSamples = [];
      this.activeBurst = true;
      this.nextSyncAt = Date.now() + SYNC_REFRESH_INTERVAL_MS;

      for (let i = 0; i < SYNC_BURST_COUNT; i++) {
        const timerId = global.setTimeout(() => {
          if (!this.running) return;
          const seq = ++this.seq;
          this.pending.set(seq, {
            sentPerf: performance.now(),
            sentEpoch: Date.now()
          });
          if (this.pending.size > 20) {
            const firstKey = this.pending.keys().next().value;
            this.pending.delete(firstKey);
          }
          this.sendPingFn({ type: "PING", seq: seq });
        }, i * SYNC_BURST_SPACING_MS);
        this._burstTimers.push(timerId);
      }

      const doneTimer = global.setTimeout(() => {
        this.activeBurst = false;
      }, SYNC_BURST_COUNT * SYNC_BURST_SPACING_MS + 2500);
      this._burstTimers.push(doneTimer);
    }

    handlePong(msg) {
      if (!msg || typeof msg.seq !== "number" || typeof msg.hostTime !== "number") return;
      const rec = this.pending.get(msg.seq);
      if (!rec) return;
      this.pending.delete(msg.seq);

      const rtt = Math.max(0, performance.now() - rec.sentPerf);
      const clientMidpoint = rec.sentEpoch + rtt / 2;
      const offset = msg.hostTime - clientMidpoint;

      this.burstSamples.push({ rtt: rtt, offset: offset });
      if (this.burstSamples.length > SYNC_BURST_COUNT) {
        this.burstSamples.shift();
      }

      const medRtt = median(this.burstSamples.map((s) => s.rtt));
      const medOffset = median(this.burstSamples.map((s) => s.offset));
      this.rttMs = Math.round(medRtt * 10) / 10;
      this.offsetMs = Math.round(medOffset * 10) / 10;
      this.sampleCount = this.burstSamples.length;
      this.lastSyncAt = Date.now();

      if (typeof this.onUpdateFn === "function") {
        this.onUpdateFn(this.getStats(), this.sampleCount >= SYNC_BURST_COUNT);
      }
    }

    getEstimatedHostNow() {
      return Date.now() + this.offsetMs;
    }

    getStats() {
      return {
        rttMs: this.rttMs,
        offsetMs: this.offsetMs,
        sampleCount: this.sampleCount,
        targetSamples: SYNC_BURST_COUNT,
        lastSyncAt: this.lastSyncAt,
        nextSyncAt: this.nextSyncAt
      };
    }
  }

  /* ------------------------------
   * Transport: Lokal-Mock (BroadcastChannel)
   * ------------------------------ */
  class MockTransport {
    constructor(role, roomCode, callbacks, options) {
      this.role = role;
      this.roomCode = roomCode;
      this.callbacks = callbacks || {};
      this.oneWayDelayMs = Math.max(0, Number(options && options.mockDelayMs) || 0);
      this.peerId = role === "host" ? "mock-host-" + roomCode : generateClientId();
      this.channel = null;
      this.closed = false;
      this.knownClients = new Set();
      this._timers = new Set();
    }

    _schedule(fn, delayMs) {
      if (delayMs <= 0) {
        fn();
        return;
      }
      const id = global.setTimeout(() => {
        this._timers.delete(id);
        if (!this.closed) fn();
      }, delayMs);
      this._timers.add(id);
    }

    _rawPost(envelope) {
      if (this.closed || !this.channel) return;
      this._schedule(() => {
        if (!this.closed && this.channel) {
          this.channel.postMessage(envelope);
        }
      }, this.oneWayDelayMs);
    }

    setMockDelayMs(ms) {
      this.oneWayDelayMs = Math.max(0, Math.min(400, Number(ms) || 0));
    }

    open() {
      return new Promise((resolve, reject) => {
        if (typeof global.BroadcastChannel !== "function") {
          reject(new Error("Dieser Browser unterstützt kein BroadcastChannel für den Lokal-Mock."));
          return;
        }
        this.channel = new global.BroadcastChannel(MOCK_CHANNEL_PREFIX + this.roomCode);

        if (this.role === "host") {
          let collision = false;
          const probeHandler = (ev) => {
            const env = ev.data;
            if (env && env.kind === "HOST_ALIVE" && env.from !== this.peerId) {
              collision = true;
            }
          };
          this.channel.addEventListener("message", probeHandler);
          this.channel.postMessage({ kind: "HOST_PROBE", from: this.peerId });

          global.setTimeout(() => {
            if (this.closed) return;
            this.channel.removeEventListener("message", probeHandler);
            if (collision) {
              this.close();
              reject(new Error("Im Lokal-Mock existiert dieser Raum-Code bereits in einem anderen Tab."));
              return;
            }
            this._attachMainListener();
            resolve({ peerId: this.peerId, roomCode: this.roomCode });
          }, 160);
        } else {
          let connected = false;
          const timeoutId = global.setTimeout(() => {
            if (!connected && !this.closed) {
              this.close();
              reject(new Error("Kein Host-Tab für Raum " + this.roomCode + " im Lokal-Mock gefunden."));
            }
          }, 2500);

          const probeHandler = (ev) => {
            const env = ev.data;
            if (env && env.kind === "HOST_ALIVE" && !connected) {
              connected = true;
              global.clearTimeout(timeoutId);
              this.channel.removeEventListener("message", probeHandler);
              this._attachMainListener();
              resolve({ peerId: this.peerId, roomCode: this.roomCode });
            }
          };
          this.channel.addEventListener("message", probeHandler);
          this.channel.postMessage({ kind: "HOST_PROBE", from: this.peerId });
        }
      });
    }

    _attachMainListener() {
      this.channel.addEventListener("message", (ev) => {
        if (this.closed) return;
        const env = ev.data;
        if (!env || typeof env !== "object") return;

        if (this.role === "host") {
          if (env.kind === "HOST_PROBE" && env.from !== this.peerId) {
            this.channel.postMessage({ kind: "HOST_ALIVE", from: this.peerId });
            return;
          }
          if (env.kind === "TO_HOST" && isValidMessage(env.payload) && env.from) {
            if (env.payload.type === "BYE" || env.payload.type === "TEMP_DROP") {
              if (this.knownClients.delete(env.from) && this.callbacks.onPeerClose) {
                this.callbacks.onPeerClose(env.from, env.payload.type === "BYE");
              }
              return;
            }
            this.knownClients.add(env.from);
            if (this.callbacks.onMessage) {
              this.callbacks.onMessage(env.from, env.payload);
            }
          }
        } else {
          if (env.kind === "HOST_CLOSING") {
            if (this.callbacks.onHostClose) this.callbacks.onHostClose("Der Host hat den Raum verlassen.");
            return;
          }
          if (env.kind === "TO_CLIENT" && env.to === this.peerId && isValidMessage(env.payload)) {
            if (this.callbacks.onMessage) {
              this.callbacks.onMessage("host", env.payload);
            }
          }
        }
      });
    }

    sendToHost(payload) {
      if (this.role !== "client") return;
      this._rawPost({ kind: "TO_HOST", from: this.peerId, payload: payload });
    }

    sendToClient(peerId, payload) {
      if (this.role !== "host") return;
      this._rawPost({ kind: "TO_CLIENT", to: peerId, payload: payload });
    }

    simulateClientDrop() {
      if (this.role !== "client" || this.closed) return;
      try {
        if (this.channel) {
          this.channel.postMessage({ kind: "TO_HOST", from: this.peerId, payload: { type: "TEMP_DROP" } });
        }
      } catch (_err) { /* noop */ }
      this.closed = true;
      this._timers.forEach((id) => global.clearTimeout(id));
      this._timers.clear();
      if (this.channel) {
        this.channel.close();
        this.channel = null;
      }
      if (this.callbacks.onHostClose) {
        this.callbacks.onHostClose("Simulierter Verbindungsabbruch (Test).");
      }
    }

    close() {
      if (this.closed) return;
      if (this.channel) {
        try {
          if (this.role === "host") {
            this.channel.postMessage({ kind: "HOST_CLOSING" });
          } else {
            this.channel.postMessage({ kind: "TO_HOST", from: this.peerId, payload: { type: "BYE" } });
          }
        } catch (_err) {
          // Kanal ggf. bereits geschlossen
        }
      }
      this.closed = true;
      this._timers.forEach((id) => global.clearTimeout(id));
      this._timers.clear();
      if (this.channel) {
        this.channel.close();
        this.channel = null;
      }
    }
  }

  /* ------------------------------
   * Transport: WebRTC via PeerJS
   * ------------------------------ */
  class PeerJSTransport {
    constructor(role, roomCode, callbacks) {
      this.role = role;
      this.roomCode = roomCode;
      this.callbacks = callbacks || {};
      this.peer = null;
      this.hostConn = null;
      this.clientConns = new Map();
      this.peerId = null;
      this.closed = false;
    }

    open() {
      return new Promise((resolve, reject) => {
        if (typeof global.Peer !== "function") {
          reject(new Error("PeerJS-Bibliothek nicht geladen (kein Internet oder CDN blockiert). Nutze den Lokal-Mock-Modus."));
          return;
        }

        let settled = false;
        const finishReject = (err) => {
          if (!settled) {
            settled = true;
            this.close();
            reject(err);
          }
        };

        const timeoutId = global.setTimeout(() => {
          finishReject(new Error("Zeitüberschreitung beim Verbindungsaufbau (10 s)."));
        }, CONNECT_TIMEOUT_MS);

        const wantedId = this.role === "host" ? PEER_PREFIX + this.roomCode : undefined;
        try {
          this.peer = wantedId
            ? new global.Peer(wantedId, { debug: 0 })
            : new global.Peer({ debug: 0 });
        } catch (err) {
          global.clearTimeout(timeoutId);
          finishReject(new Error(mapPeerError(err)));
          return;
        }

        this.peer.on("error", (err) => {
          if (!settled) {
            global.clearTimeout(timeoutId);
            finishReject(new Error(mapPeerError(err)));
          } else if (this.callbacks.onStatus) {
            this.callbacks.onStatus("error", mapPeerError(err));
          }
        });

        this.peer.on("disconnected", () => {
          if (this.closed) return;
          if (this.callbacks.onSignalingState) {
            this.callbacks.onSignalingState("disconnected", "Signaling-Server getrennt – versuche Reconnect …");
          } else if (this.callbacks.onStatus) {
            this.callbacks.onStatus("warn", "Signaling-Verbindung getrennt – versuche Reconnect …");
          }
          try {
            if (this.peer && !this.peer.destroyed) this.peer.reconnect();
          } catch (_err) {
            // Ignorieren
          }
        });

        this.peer.on("open", (id) => {
          this.peerId = id;
          if (settled && this.callbacks.onSignalingState) {
            this.callbacks.onSignalingState("connected", "Signaling-Verbindung wiederhergestellt.");
            return;
          }
          if (this.role === "host") {
            global.clearTimeout(timeoutId);
            settled = true;
            resolve({ peerId: id, roomCode: this.roomCode });
          } else {
            const hostId = PEER_PREFIX + this.roomCode;
            const conn = this.peer.connect(hostId, {
              serialization: "json",
              reliable: true
            });
            this.hostConn = conn;

            conn.on("open", () => {
              if (!settled) {
                global.clearTimeout(timeoutId);
                settled = true;
                resolve({ peerId: id, roomCode: this.roomCode });
              }
            });

            conn.on("data", (data) => {
              if (!this.closed && isValidMessage(data) && this.callbacks.onMessage) {
                this.callbacks.onMessage("host", data);
              }
            });

            conn.on("close", () => {
              if (!this.closed && this.callbacks.onHostClose) {
                this.callbacks.onHostClose("Verbindung zum Host wurde geschlossen.");
              }
            });

            conn.on("error", (err) => {
              if (!settled) {
                global.clearTimeout(timeoutId);
                finishReject(new Error(mapPeerError(err)));
              } else if (this.callbacks.onStatus) {
                this.callbacks.onStatus("error", mapPeerError(err));
              }
            });
          }
        });

        if (this.role === "host") {
          this.peer.on("connection", (conn) => {
            if (this.closed) {
              conn.close();
              return;
            }
            const remoteId = conn.peer;
            this.clientConns.set(remoteId, conn);

            conn.on("data", (data) => {
              if (this.closed || !isValidMessage(data)) return;
              if (data.type === "BYE" || data.type === "TEMP_DROP") {
                this._dropClient(remoteId, data.type === "BYE");
                return;
              }
              if (this.callbacks.onMessage) {
                this.callbacks.onMessage(remoteId, data);
              }
            });

            conn.on("close", () => {
              this._dropClient(remoteId, false);
            });

            conn.on("error", () => {
              this._dropClient(remoteId, false);
            });
          });
        }
      });
    }

    reconnectSignaling() {
      if (this.closed || !this.peer || this.peer.destroyed) return false;
      try {
        this.peer.reconnect();
        return true;
      } catch (_err) {
        return false;
      }
    }

    simulateClientDrop() {
      if (this.role !== "client" || this.closed) return;
      try {
        if (this.hostConn && this.hostConn.open) {
          this.hostConn.send({ type: "TEMP_DROP" });
        }
      } catch (_err) { /* noop */ }
      this.closed = true;
      if (this.hostConn) {
        try { this.hostConn.close(); } catch (_err) { /* noop */ }
        this.hostConn = null;
      }
      if (this.peer) {
        try { this.peer.destroy(); } catch (_err) { /* noop */ }
        this.peer = null;
      }
      if (this.callbacks.onHostClose) {
        this.callbacks.onHostClose("Simulierter Verbindungsabbruch (Test).");
      }
    }

    _dropClient(remoteId, voluntary) {
      const existing = this.clientConns.get(remoteId);
      if (!existing) return;
      this.clientConns.delete(remoteId);
      try {
        existing.close();
      } catch (_err) {
        // Ignorieren
      }
      if (!this.closed && this.callbacks.onPeerClose) {
        this.callbacks.onPeerClose(remoteId, Boolean(voluntary));
      }
    }

    sendToHost(payload) {
      if (this.hostConn && this.hostConn.open) {
        this.hostConn.send(payload);
      }
    }

    sendToClient(peerId, payload) {
      const conn = this.clientConns.get(peerId);
      if (conn && conn.open) {
        conn.send(payload);
      }
    }

    close() {
      if (this.closed) return;
      try {
        if (this.role === "client" && this.hostConn && this.hostConn.open) {
          this.hostConn.send({ type: "BYE" });
        }
      } catch (_err) {
        // Ignorieren
      }
      this.closed = true;
      this.clientConns.forEach((conn) => {
        try { conn.close(); } catch (_err) { /* noop */ }
      });
      this.clientConns.clear();
      if (this.hostConn) {
        try { this.hostConn.close(); } catch (_err) { /* noop */ }
        this.hostConn = null;
      }
      if (this.peer) {
        try { this.peer.destroy(); } catch (_err) { /* noop */ }
        this.peer = null;
      }
    }
  }

  /* ------------------------------
   * Einheitlicher Network-Client / Host-Wrapper
   * ------------------------------ */
  class NetworkSession {
    constructor(opts) {
      this.mode = opts.mode === "mock" ? "mock" : "peerjs";
      this.role = opts.role;
      this.roomCode = sanitizeRoomCode(opts.roomCode) || generateRoomCode(4);
      this.mockDelayMs = Number(opts.mockDelayMs) || 0;
      this.handlers = opts.handlers || {};
      this.transport = null;
      this.clockSync = null;
      this.connected = false;
    }

    async start() {
      const cb = {
        onMessage: (fromId, msg) => this._handleIncoming(fromId, msg),
        onPeerClose: (peerId, voluntary) => {
          if (this.handlers.onPeerClose) this.handlers.onPeerClose(peerId, voluntary);
        },
        onHostClose: (reason) => {
          this.connected = false;
          if (this.clockSync) this.clockSync.stop();
          if (this.handlers.onHostClose) this.handlers.onHostClose(reason);
        },
        onSignalingState: (state, text) => {
          if (this.handlers.onSignalingState) this.handlers.onSignalingState(state, text);
        },
        onStatus: (level, text) => {
          if (this.handlers.onStatus) this.handlers.onStatus(level, text);
        }
      };

      this.transport = this.mode === "mock"
        ? new MockTransport(this.role, this.roomCode, cb, { mockDelayMs: this.mockDelayMs })
        : new PeerJSTransport(this.role, this.roomCode, cb);

      const info = await this.transport.open();
      this.connected = true;

      if (this.role === "client") {
        this.clockSync = new ClockSyncManager(
          (pingMsg) => this.sendToHost(pingMsg),
          (stats, burstComplete) => {
            if (this.handlers.onSyncUpdate) this.handlers.onSyncUpdate(stats, burstComplete);
            if (burstComplete) {
              this.sendToHost({
                type: "SYNC_REPORT",
                rttMs: stats.rttMs,
                offsetMs: stats.offsetMs,
                sampleCount: stats.sampleCount,
                lastSyncAt: stats.lastSyncAt
              });
            }
          }
        );
      }

      return info;
    }

    _handleIncoming(fromId, msg) {
      if (this.role === "host" && msg.type === "PING") {
        this.sendToClient(fromId, {
          type: "PONG",
          seq: msg.seq,
          hostTime: Date.now()
        });
        return;
      }

      if (this.role === "client" && msg.type === "PONG") {
        if (this.clockSync) this.clockSync.handlePong(msg);
        return;
      }

      if (this.handlers.onMessage) {
        this.handlers.onMessage(fromId, msg);
      }
    }

    startClockSync() {
      if (this.clockSync) this.clockSync.start();
    }

    triggerClockSyncNow() {
      if (this.clockSync) this.clockSync.triggerBurst();
    }

    reconnectSignaling() {
      if (this.transport && typeof this.transport.reconnectSignaling === "function") {
        return this.transport.reconnectSignaling();
      }
      return false;
    }

    simulateClientDrop() {
      if (this.transport && typeof this.transport.simulateClientDrop === "function") {
        this.connected = false;
        if (this.clockSync) this.clockSync.stop();
        this.transport.simulateClientDrop();
      }
    }

    getEstimatedHostNow() {
      if (this.role === "host") return Date.now();
      return this.clockSync ? this.clockSync.getEstimatedHostNow() : Date.now();
    }

    getSyncStats() {
      if (this.role === "host") {
        return {
          rttMs: 0,
          offsetMs: 0,
          sampleCount: SYNC_BURST_COUNT,
          targetSamples: SYNC_BURST_COUNT,
          lastSyncAt: Date.now(),
          nextSyncAt: null
        };
      }
      return this.clockSync
        ? this.clockSync.getStats()
        : { rttMs: null, offsetMs: 0, sampleCount: 0, targetSamples: SYNC_BURST_COUNT, lastSyncAt: null, nextSyncAt: null };
    }

    setMockDelayMs(ms) {
      this.mockDelayMs = ms;
      if (this.transport && typeof this.transport.setMockDelayMs === "function") {
        this.transport.setMockDelayMs(ms);
      }
    }

    sendToHost(msg) {
      if (this.transport) this.transport.sendToHost(msg);
    }

    sendToClient(peerId, msg) {
      if (this.transport) this.transport.sendToClient(peerId, msg);
    }

    destroy() {
      this.connected = false;
      if (this.clockSync) {
        this.clockSync.stop();
        this.clockSync = null;
      }
      if (this.transport) {
        this.transport.close();
        this.transport = null;
      }
    }
  }

  global.TMNNetwork = {
    CODE_ALPHABET: CODE_ALPHABET,
    SYNC_BURST_COUNT: SYNC_BURST_COUNT,
    SYNC_REFRESH_INTERVAL_MS: SYNC_REFRESH_INTERVAL_MS,
    generateRoomCode: generateRoomCode,
    sanitizeRoomCode: sanitizeRoomCode,
    isPeerJSLoaded: function () { return typeof global.Peer === "function"; },
    NetworkSession: NetworkSession
  };
})(window);
