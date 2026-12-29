/* The Mind Net - js/ui.js (v0.3.0)
 * Lobby, komplettes Spielfeld inkl. Wurfstern-Abstimmung (SHURIKEN_RESOLVE),
 * dezente Web-Audio-Signale, Haptik (Vibration), automatischer Screen Wake Lock,
 * visuelle Reconnect-Hinweise (Client Auto-Reconnect + Host Signaling),
 * sichtbares Slow-Mo-Badge im HUD & deutliches Abbruch-Feedback beim Hold-to-Arm.
 */
(function (global) {
  "use strict";

  const STORAGE_NAME_KEY = "tmn_player_name";
  const STORAGE_MODE_KEY = "tmn_transport_mode";
  const STORAGE_SOUND_KEY = "tmn_sound_enabled";
  const STORAGE_VIB_KEY = "tmn_vib_enabled";
  const SESSION_TOKEN_KEY = "tmn_client_token";

  const RECONNECT_DELAYS_MS = [1500, 3000, 5000, 7500, 10000];

  const dom = {};
  let session = null;
  let host = null;
  let currentRole = null;
  let currentMode = "peerjs";
  let currentRoomCode = "";
  let currentPlayerName = "";
  let myPlayerId = null;
  let clientToken = null;
  let latestSnapshot = null;
  let uiTimerId = null;

  // Audio, Haptik & Wake Lock
  let soundEnabled = true;
  let vibEnabled = true;
  let audioCtx = null;
  let wakeLockSentinel = null;
  let wakeLockWanted = true;

  // Banner & Cue Tracking
  let lastShownBannerId = 0;
  let lastHandledCueId = 0;
  let bannerHideTimer = null;

  // Reconnect-State
  let userInitiatedLeave = false;
  let isReconnecting = false;
  let reconnectAttempt = 0;
  let reconnectTimerId = null;
  let hostSignalingLost = false;

  // Pointer-State: Hold-to-Arm (PLAYING)
  let armPointerId = null;
  let armActive = false;
  let armInside = false;
  let armSuppressedByPile = false;
  let armStartPileVersion = 0;
  let armAbortFlashUntil = 0;
  let armAbortFlashReason = "";
  let armAbortFlashTimer = null;

  // Pointer-State: Hold-to-Sync (SYNC_READY)
  let syncPointerId = null;
  let syncHeldLocal = false;

  function $(id) {
    return document.getElementById(id);
  }

  function safeGetStorage(key, fallback) {
    try {
      const val = global.localStorage.getItem(key);
      return val !== null ? val : fallback;
    } catch (_err) {
      return fallback;
    }
  }

  function safeSetStorage(key, val) {
    try {
      global.localStorage.setItem(key, val);
    } catch (_err) { /* noop */ }
  }

  function getOrCreateClientToken() {
    if (clientToken) return clientToken;
    try {
      const existing = global.sessionStorage.getItem(SESSION_TOKEN_KEY);
      if (existing) {
        clientToken = existing;
        return clientToken;
      }
    } catch (_err) { /* noop */ }
    const fresh = "tok-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
    clientToken = fresh;
    try {
      global.sessionStorage.setItem(SESSION_TOKEN_KEY, fresh);
    } catch (_err) { /* noop */ }
    return clientToken;
  }

  function formatClock(epochMs) {
    if (typeof epochMs !== "number" || !Number.isFinite(epochMs)) return "--:--:--.---";
    const d = new Date(epochMs);
    const pad2 = (n) => String(n).padStart(2, "0");
    const pad3 = (n) => String(n).padStart(3, "0");
    return pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds()) + "." + pad3(d.getMilliseconds());
  }

  function formatShortTime(epochMs) {
    const d = new Date(epochMs);
    const pad2 = (n) => String(n).padStart(2, "0");
    return pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds());
  }

  function formatSignedMs(val) {
    if (val === null || val === undefined || !Number.isFinite(val)) return "-- ms";
    const rounded = Math.round(val * 10) / 10;
    return (rounded > 0 ? "+" : "") + rounded + " ms";
  }

  function formatMs(val) {
    if (val === null || val === undefined || !Number.isFinite(val)) return "-- ms";
    return (Math.round(val * 10) / 10) + " ms";
  }

  function escapeHtml(text) {
    const div = document.createElement("div");
    div.textContent = String(text || "");
    return div.innerHTML;
  }

  /* ------------------------------
   * Dezente Audio-Signale (Web Audio API, 100% offline)
   * ------------------------------ */
  function ensureAudioContext() {
    if (!soundEnabled) return null;
    const Ctx = global.AudioContext || global.webkitAudioContext;
    if (!Ctx) return null;
    if (!audioCtx) {
      try {
        audioCtx = new Ctx();
      } catch (_err) {
        return null;
      }
    }
    if (audioCtx.state === "suspended") {
      try { audioCtx.resume(); } catch (_err) { /* noop */ }
    }
    return audioCtx;
  }

  function scheduleTone(ctx, freq, startOffset, duration, type, peakGain) {
    const now = ctx.currentTime + startOffset;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type || "sine";
    osc.frequency.setValueAtTime(freq, now);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(peakGain, now + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  function playSoundCue(cueType) {
    if (!soundEnabled) return;
    const ctx = ensureAudioContext();
    if (!ctx) return;

    try {
      switch (cueType) {
        case "arm":
          scheduleTone(ctx, 270, 0, 0.045, "sine", 0.045);
          break;
        case "cancel":
          scheduleTone(ctx, 310, 0, 0.06, "triangle", 0.065);
          scheduleTone(ctx, 215, 0.065, 0.09, "triangle", 0.065);
          break;
        case "play":
          scheduleTone(ctx, 540, 0, 0.11, "sine", 0.075);
          break;
        case "graceSave":
          scheduleTone(ctx, 523.25, 0, 0.10, "sine", 0.075);
          scheduleTone(ctx, 659.25, 0.08, 0.12, "sine", 0.08);
          scheduleTone(ctx, 783.99, 0.16, 0.18, "sine", 0.08);
          break;
        case "syncGo":
          scheduleTone(ctx, 440, 0, 0.11, "sine", 0.07);
          scheduleTone(ctx, 659.25, 0.09, 0.19, "sine", 0.08);
          break;
        case "shurikenVote":
          scheduleTone(ctx, 587.33, 0, 0.12, "sine", 0.07);
          scheduleTone(ctx, 739.99, 0.11, 0.14, "sine", 0.07);
          break;
        case "shurikenResolve":
          scheduleTone(ctx, 440, 0, 0.09, "triangle", 0.07);
          scheduleTone(ctx, 554.37, 0.08, 0.10, "triangle", 0.075);
          scheduleTone(ctx, 659.25, 0.16, 0.22, "sine", 0.08);
          break;
        case "mistake":
          scheduleTone(ctx, 195, 0, 0.22, "triangle", 0.10);
          scheduleTone(ctx, 165, 0.12, 0.28, "triangle", 0.10);
          break;
        case "levelClear":
          scheduleTone(ctx, 523.25, 0, 0.11, "sine", 0.075);
          scheduleTone(ctx, 659.25, 0.09, 0.12, "sine", 0.08);
          scheduleTone(ctx, 783.99, 0.18, 0.14, "sine", 0.08);
          scheduleTone(ctx, 1046.5, 0.28, 0.25, "sine", 0.085);
          break;
        case "victory":
          scheduleTone(ctx, 523.25, 0, 0.12, "sine", 0.08);
          scheduleTone(ctx, 659.25, 0.10, 0.12, "sine", 0.08);
          scheduleTone(ctx, 783.99, 0.20, 0.14, "sine", 0.085);
          scheduleTone(ctx, 1046.5, 0.30, 0.40, "sine", 0.09);
          break;
        case "gameOver":
          scheduleTone(ctx, 329.63, 0, 0.18, "triangle", 0.085);
          scheduleTone(ctx, 277.18, 0.18, 0.20, "triangle", 0.085);
          scheduleTone(ctx, 220.0, 0.38, 0.36, "triangle", 0.09);
          break;
        default:
          break;
      }
    } catch (_err) { /* noop */ }
  }

  /* ------------------------------
   * Haptisches Feedback (Vibration API)
   * ------------------------------ */
  function playVibCue(cueType) {
    if (!vibEnabled) return;
    if (typeof navigator.vibrate !== "function") return;

    const patterns = {
      arm: [15],
      cancel: [22, 35, 22],
      play: [25],
      graceSave: [25, 45, 45],
      syncGo: [30, 40, 60],
      shurikenVote: [25, 35, 25],
      shurikenResolve: [20, 30, 20, 30, 45],
      mistake: [140, 60, 140],
      levelClear: [40, 45, 70],
      victory: [50, 40, 50, 40, 120],
      gameOver: [180, 80, 240]
    };
    const pat = patterns[cueType];
    if (pat) {
      try { navigator.vibrate(pat); } catch (_err) { /* noop */ }
    }
  }

  function triggerFeedbackCue(cueType) {
    playSoundCue(cueType);
    playVibCue(cueType);
  }

  function updateFeedbackButtonsUI() {
    dom.btnToggleSound.textContent = soundEnabled ? "Ton: An" : "Ton: Aus";
    dom.btnToggleSound.classList.toggle("btn-active", soundEnabled);

    const hasVib = typeof navigator.vibrate === "function";
    dom.btnToggleVib.textContent = hasVib ? (vibEnabled ? "Vib: An" : "Vib: Aus") : "Vib: N/V";
    dom.btnToggleVib.classList.toggle("btn-active", hasVib && vibEnabled);
  }

  /* ------------------------------
   * Feedback, Banner & Reconnect UI
   * ------------------------------ */
  function showFeedback(el, level, text) {
    if (!text) {
      el.className = "feedback hidden";
      el.textContent = "";
      return;
    }
    el.className = "feedback " + (level || "");
    el.textContent = text;
  }

  function showLocalGameBanner(kind, text, durationMs) {
    dom.gameBanner.className = "game-banner " + (kind || "");
    dom.gameBanner.textContent = text;
    if (bannerHideTimer !== null) global.clearTimeout(bannerHideTimer);
    bannerHideTimer = global.setTimeout(() => {
      dom.gameBanner.classList.add("hidden");
      bannerHideTimer = null;
    }, durationMs || 2800);
  }

  function showGameBanner(banner) {
    if (!banner || banner.id === lastShownBannerId) return;
    lastShownBannerId = banner.id;
    showLocalGameBanner(banner.kind, banner.text, 3200);
  }

  function setStatusDot(state) {
    dom.statusDot.className = "brand-dot" + (state ? " " + state : "");
  }

  function updateReconnectBanner() {
    // Fall 1: Client ist im Reconnect-Prozess
    if (currentRole === "client" && isReconnecting) {
      dom.reconnectBanner.classList.remove("hidden");
      dom.reconnectBanner.classList.add("is-error");
      dom.reconnectTitle.textContent = "Verbindung zum Host unterbrochen";
      const maxTries = RECONNECT_DELAYS_MS.length;
      dom.reconnectDetail.textContent = reconnectAttempt < maxTries
        ? "Automatischer Reconnect-Versuch " + (reconnectAttempt + 1) + " / " + maxTries + " läuft …"
        : "Automatischer Reconnect erschöpft. Host prüfen oder manuell neu verbinden.";
      dom.btnReconnectNow.classList.remove("hidden");
      dom.btnReconnectNow.textContent = "Jetzt neu verbinden";
      dom.btnReconnectLeave.classList.remove("hidden");
      return;
    }

    // Fall 2: Host hat Signaling-Verbindung zum PeerJS-Server verloren
    if (currentRole === "host" && hostSignalingLost) {
      dom.reconnectBanner.classList.remove("hidden");
      dom.reconnectBanner.classList.remove("is-error");
      dom.reconnectTitle.textContent = "PeerJS-Signaling getrennt (Host)";
      dom.reconnectDetail.textContent = "Bestehende Spieler bleiben verbunden, neue Beitritte/Reconnects pausieren bis zur Wiederverbindung.";
      dom.btnReconnectNow.classList.remove("hidden");
      dom.btnReconnectNow.textContent = "Signaling neu verbinden";
      dom.btnReconnectLeave.classList.add("hidden");
      return;
    }

    // Fall 3: Im laufenden Spiel ist mindestens ein Mitspieler offline
    if (latestSnapshot && latestSnapshot.phase !== "LOBBY") {
      const offline = latestSnapshot.players.filter(function (p) { return !p.connected; });
      if (offline.length > 0) {
        const names = offline.map(function (p) { return p.name; }).join(", ");
        dom.reconnectBanner.classList.remove("hidden");
        dom.reconnectBanner.classList.remove("is-error");
        dom.reconnectTitle.textContent = "Mitspieler getrennt – warte auf Reconnect";
        dom.reconnectDetail.textContent = names + " hat die Verbindung verloren. Handkarten bleiben für den Wiedereinstieg gesichert.";
        dom.btnReconnectNow.classList.add("hidden");
        dom.btnReconnectLeave.classList.add("hidden");
        return;
      }
    }

    dom.reconnectBanner.classList.add("hidden");
  }

  function appendLocalLog(level, text) {
    const li = document.createElement("li");
    li.className = "log-" + (level || "info");
    const t = document.createElement("span");
    t.className = "log-time";
    t.textContent = formatShortTime(Date.now());
    const body = document.createElement("span");
    body.textContent = text;
    li.appendChild(t);
    li.appendChild(body);
    dom.eventLog.insertBefore(li, dom.eventLog.firstChild);
    while (dom.eventLog.children.length > 50) {
      dom.eventLog.removeChild(dom.eventLog.lastChild);
    }
  }

  function renderHostEvents(events) {
    dom.eventLog.innerHTML = "";
    if (!events || events.length === 0) return;
    events.forEach(function (ev) {
      const li = document.createElement("li");
      li.className = "log-" + (ev.level || "info");
      const t = document.createElement("span");
      t.className = "log-time";
      t.textContent = formatShortTime(ev.time);
      const body = document.createElement("span");
      body.textContent = ev.text;
      li.appendChild(t);
      li.appendChild(body);
      dom.eventLog.appendChild(li);
    });
  }

  function getSelectedMode() {
    const checked = document.querySelector('input[name="transport-mode"]:checked');
    return checked ? checked.value : "peerjs";
  }

  function setSelectedMode(mode) {
    const target = document.querySelector('input[name="transport-mode"][value="' + mode + '"]');
    if (target) target.checked = true;
    updateModeUI();
  }

  function updateModeUI() {
    const mode = getSelectedMode();
    safeSetStorage(STORAGE_MODE_KEY, mode);
    dom.mockSettingsLobby.classList.toggle("hidden", mode !== "mock");
  }

  function syncLagSliders(val) {
    const clamped = Math.max(0, Math.min(400, Number(val) || 0));
    dom.lagLobbyInput.value = String(clamped);
    dom.lagRoomInput.value = String(clamped);
    dom.lagLobbyVal.textContent = clamped + " ms";
    dom.lagRoomVal.textContent = clamped + " ms";
    dom.rttLobbyVal.textContent = (clamped * 2) + " ms";
    dom.rttRoomVal.textContent = (clamped * 2) + " ms";
    if (session) session.setMockDelayMs(clamped);
  }

  function setLobbyButtonsDisabled(disabled) {
    dom.btnCreate.disabled = disabled;
    dom.btnJoin.disabled = disabled;
  }

  function updatePeerLibBadge() {
    if (global.TMNNetwork.isPeerJSLoaded()) {
      dom.peerLibStatus.textContent = "PeerJS bereit";
      dom.peerLibStatus.className = "pill pill-ok";
    } else {
      dom.peerLibStatus.textContent = "PeerJS nicht geladen (Offline?)";
      dom.peerLibStatus.className = "pill pill-amber";
    }
  }

  /* ------------------------------
   * Raum erstellen / beitreten / Reconnect / verlassen
   * ------------------------------ */
  async function createRoom() {
    ensureAudioContext();
    const playerName = dom.playerName.value.trim() || "Host";
    safeSetStorage(STORAGE_NAME_KEY, playerName);
    const mode = getSelectedMode();
    const roomCode = global.TMNNetwork.generateRoomCode(4);
    const mockDelayMs = Number(dom.lagLobbyInput.value) || 0;

    showFeedback(dom.lobbyFeedback, "", "");
    setLobbyButtonsDisabled(true);
    userInitiatedLeave = false;
    hostSignalingLost = false;

    try {
      const nextSession = new global.TMNNetwork.NetworkSession({
        mode: mode,
        role: "host",
        roomCode: roomCode,
        mockDelayMs: mockDelayMs,
        handlers: {
          onMessage: (fromId, msg) => {
            if (host) host.handleMessage(fromId, msg);
          },
          onPeerClose: (peerId, voluntary) => {
            if (host) host.handleDisconnect(peerId, voluntary);
          },
          onSignalingState: (state, text) => {
            hostSignalingLost = (state === "disconnected");
            setStatusDot(hostSignalingLost ? "warn" : "ok");
            appendLocalLog(hostSignalingLost ? "warn" : "ok", text);
            updateReconnectBanner();
          },
          onStatus: (level, text) => {
            showFeedback(dom.roomFeedback, level, text);
            appendLocalLog(level === "error" ? "err" : "warn", text);
          }
        }
      });

      await nextSession.start();
      session = nextSession;
      currentRole = "host";
      currentMode = mode;
      currentRoomCode = roomCode;
      currentPlayerName = playerName;
      myPlayerId = "HOST";

      host = new global.TMNHost.MindHost({
        roomCode: roomCode,
        hostName: playerName,
        sendToClient: (peerId, msg) => session.sendToClient(peerId, msg),
        onHostSnapshot: (snap) => applySnapshot(snap),
        onLog: () => {}
      });

      enterRoomView();
      host.broadcast();
      setStatusDot("ok");
      dom.roomConnPill.textContent = "Host aktiv";
      dom.roomConnPill.className = "pill pill-ok";
    } catch (err) {
      showFeedback(dom.lobbyFeedback, "error", err.message || "Raum konnte nicht erstellt werden.");
      setStatusDot("err");
    } finally {
      setLobbyButtonsDisabled(false);
    }
  }

  async function openClientSession(roomCode, mode, playerName, mockDelayMs) {
    const nextSession = new global.TMNNetwork.NetworkSession({
      mode: mode,
      role: "client",
      roomCode: roomCode,
      mockDelayMs: mockDelayMs,
      handlers: {
        onMessage: (_fromId, msg) => handleClientMessage(msg),
        onHostClose: (reason) => handleUnexpectedHostDrop(reason),
        onStatus: (level, text) => {
          showFeedback(dom.roomFeedback, level, text);
          appendLocalLog(level === "error" ? "err" : "warn", text);
        },
        onSyncUpdate: (stats, burstComplete) => {
          updateSyncStatsUI();
          if (burstComplete) {
            appendLocalLog(
              "info",
              "Clock-Sync fertig: Median RTT=" + formatMs(stats.rttMs) + ", Offset=" + formatSignedMs(stats.offsetMs)
            );
          }
        }
      }
    });

    await nextSession.start();
    session = nextSession;
    session.sendToHost({
      type: "JOIN",
      name: playerName,
      clientToken: getOrCreateClientToken()
    });
  }

  async function joinRoom() {
    ensureAudioContext();
    const playerName = dom.playerName.value.trim() || "Spieler";
    safeSetStorage(STORAGE_NAME_KEY, playerName);
    const mode = getSelectedMode();
    const roomCode = global.TMNNetwork.sanitizeRoomCode(dom.roomCodeInput.value);
    dom.roomCodeInput.value = roomCode;
    const mockDelayMs = Number(dom.lagLobbyInput.value) || 0;

    if (roomCode.length !== 4) {
      showFeedback(dom.lobbyFeedback, "error", "Bitte einen 4-stelligen Raum-Code eingeben.");
      return;
    }

    showFeedback(dom.lobbyFeedback, "", "");
    setLobbyButtonsDisabled(true);
    userInitiatedLeave = false;
    stopReconnectLoop();

    try {
      currentRole = "client";
      currentMode = mode;
      currentRoomCode = roomCode;
      currentPlayerName = playerName;

      await openClientSession(roomCode, mode, playerName, mockDelayMs);
      enterRoomView();
      setStatusDot("warn");
      dom.roomConnPill.textContent = "Warte auf Welcome …";
      dom.roomConnPill.className = "pill pill-amber";
    } catch (err) {
      currentRole = null;
      showFeedback(dom.lobbyFeedback, "error", err.message || "Beitritt fehlgeschlagen.");
      setStatusDot("err");
    } finally {
      setLobbyButtonsDisabled(false);
    }
  }

  function handleUnexpectedHostDrop(reason) {
    if (userInitiatedLeave || currentRole !== "client") return;
    if (session) {
      session.destroy();
      session = null;
    }
    isReconnecting = true;
    reconnectAttempt = 0;
    dom.roomConnPill.textContent = "Reconnect …";
    dom.roomConnPill.className = "pill pill-danger";
    setStatusDot("err");
    appendLocalLog("err", (reason || "Verbindung zum Host verloren.") + " Starte Auto-Reconnect …");
    updateReconnectBanner();
    scheduleNextReconnect();
  }

  function scheduleNextReconnect() {
    if (reconnectTimerId !== null) {
      global.clearTimeout(reconnectTimerId);
      reconnectTimerId = null;
    }
    if (!isReconnecting || userInitiatedLeave || currentRole !== "client") return;
    if (reconnectAttempt >= RECONNECT_DELAYS_MS.length) {
      updateReconnectBanner();
      return;
    }

    const delay = RECONNECT_DELAYS_MS[reconnectAttempt];
    updateReconnectBanner();
    reconnectTimerId = global.setTimeout(() => {
      reconnectTimerId = null;
      attemptClientReconnect();
    }, delay);
  }

  async function attemptClientReconnect() {
    if (!isReconnecting || userInitiatedLeave || currentRole !== "client") return;
    if (reconnectTimerId !== null) {
      global.clearTimeout(reconnectTimerId);
      reconnectTimerId = null;
    }

    reconnectAttempt += 1;
    dom.btnReconnectNow.disabled = true;
    dom.reconnectDetail.textContent = "Verbinde mit Raum " + currentRoomCode + " (Versuch " + reconnectAttempt + ") …";

    try {
      const mockDelayMs = Number(dom.lagRoomInput.value) || 0;
      await openClientSession(currentRoomCode, currentMode, currentPlayerName, mockDelayMs);
      // Erfolg wird endgueltig bei WELCOME quittiert
    } catch (err) {
      appendLocalLog("warn", "Reconnect-Versuch " + reconnectAttempt + " fehlgeschlagen: " + (err.message || err));
      if (isReconnecting) scheduleNextReconnect();
    } finally {
      dom.btnReconnectNow.disabled = false;
    }
  }

  function stopReconnectLoop() {
    isReconnecting = false;
    reconnectAttempt = 0;
    if (reconnectTimerId !== null) {
      global.clearTimeout(reconnectTimerId);
      reconnectTimerId = null;
    }
  }

  function handleClientMessage(msg) {
    switch (msg.type) {
      case "WELCOME":
        myPlayerId = msg.playerId;
        stopReconnectLoop();
        dom.roomConnPill.textContent = "Verbunden";
        dom.roomConnPill.className = "pill pill-ok";
        setStatusDot("ok");
        showFeedback(dom.roomFeedback, msg.reconnected ? "ok" : "", msg.reconnected ? "Verbindung wiederhergestellt!" : "");
        appendLocalLog(
          "ok",
          msg.reconnected
            ? "Reconnect zu Raum " + currentRoomCode + " erfolgreich! Starte Clock-Sync."
            : "Mit Raum " + currentRoomCode + " verbunden. Initial Clock-Sync gestartet."
        );
        updateReconnectBanner();
        if (session) session.startClockSync();
        break;
      case "JOIN_REJECTED":
        stopReconnectLoop();
        leaveRoom();
        showFeedback(dom.lobbyFeedback, "error", msg.reason || "Beitritt abgelehnt.");
        break;
      case "STATE_SNAPSHOT":
        applySnapshot(msg.state);
        break;
      default:
        break;
    }
  }

  function enterRoomView() {
    dom.viewLobby.classList.add("hidden");
    dom.viewRoom.classList.remove("hidden");
    dom.roomCodeBtn.textContent = currentRoomCode;
    dom.roomModePill.textContent = currentMode === "mock" ? "Lokal-Mock" : "PeerJS / WebRTC";
    dom.roomModePill.className = "pill " + (currentMode === "mock" ? "pill-amber" : "pill-ok");
    dom.roomRolePill.textContent = currentRole === "host" ? "Host" : "Client";
    dom.hostTestOptions.classList.toggle("hidden", currentRole !== "host");
    dom.btnStartGame.classList.toggle("hidden", currentRole !== "host");
    dom.clientWaitHint.classList.toggle("hidden", currentRole === "host");
    dom.btnSyncNow.classList.toggle("hidden", currentRole === "host");
    dom.btnSimDisconnect.classList.toggle("hidden", currentRole === "host");
    dom.btnHostToLobby.classList.toggle("hidden", currentRole !== "host");
    dom.mockSettingsRoom.classList.toggle("hidden", currentMode !== "mock");
    if (currentRole === "host") {
      dom.optSyncToggle.checked = false;
      dom.optGraceMs.value = "300";
    }
    showFeedback(dom.roomFeedback, "", "");
    dom.gameBanner.classList.add("hidden");
    dom.eventLog.innerHTML = "";
    lastShownBannerId = 0;
    lastHandledCueId = 0;
    updateReconnectBanner();
    startUILoop();
    updateSyncStatsUI();
    if (wakeLockWanted) requestWakeLock(true);
  }

  function leaveRoom() {
    userInitiatedLeave = true;
    stopReconnectLoop();
    hostSignalingLost = false;
    resetArmPointer(false);
    resetSyncPointer(false);
    stopUILoop();
    releaseWakeLock();
    if (bannerHideTimer !== null) {
      global.clearTimeout(bannerHideTimer);
      bannerHideTimer = null;
    }
    if (armAbortFlashTimer !== null) {
      global.clearTimeout(armAbortFlashTimer);
      armAbortFlashTimer = null;
    }
    if (host) {
      host.destroy();
      host = null;
    }
    if (session) {
      session.destroy();
      session = null;
    }
    latestSnapshot = null;
    myPlayerId = null;
    currentRole = null;
    currentRoomCode = "";
    dom.viewRoom.classList.add("hidden");
    dom.viewLobby.classList.remove("hidden");
    dom.reconnectBanner.classList.add("hidden");
    setStatusDot("");
    updatePeerLibBadge();
  }

  /* ------------------------------
   * Snapshot & UI-Rendering
   * ------------------------------ */
  function renderHandCards(container, hand, pendingCard) {
    container.innerHTML = "";
    if (pendingCard !== null && pendingCard !== undefined) {
      const pc = document.createElement("div");
      pc.className = "play-card hand-card is-pending";
      pc.textContent = String(pendingCard);
      pc.title = "Wird vom Host geprüft …";
      container.appendChild(pc);
    }
    if (!hand || hand.length === 0) {
      if (pendingCard === null || pendingCard === undefined) {
        const empty = document.createElement("span");
        empty.className = "muted small-note";
        empty.textContent = "Alle deine Karten sind gelegt.";
        container.appendChild(empty);
      }
      return;
    }
    hand.forEach(function (card, idx) {
      const el = document.createElement("div");
      el.className = "play-card hand-card" + (idx === 0 && !pendingCard ? " is-lowest" : "");
      el.textContent = String(card);
      container.appendChild(el);
    });
  }

  function renderDiscardList(container, discarded, chipClass) {
    container.innerHTML = "";
    if (!discarded || discarded.length === 0) {
      const span = document.createElement("span");
      span.className = "muted small-note";
      span.textContent = "Keine";
      container.appendChild(span);
      return;
    }
    const cls = chipClass || "discard-chip";
    discarded.forEach(function (d) {
      const chip = document.createElement("span");
      chip.className = cls;
      chip.innerHTML = "<strong>" + escapeHtml(d.card) + "</strong> " + escapeHtml(d.playerName);
      container.appendChild(chip);
    });
  }

  function applySnapshot(snapshot) {
    if (!snapshot) return;

    const prevPhase = latestSnapshot ? latestSnapshot.phase : null;
    latestSnapshot = snapshot;

    // Audio- & Vibrations-Cue genau einmal ausloesen
    if (snapshot.lastCue && snapshot.lastCue.id !== lastHandledCueId) {
      const isInitialSync = (lastHandledCueId === 0 && prevPhase === null);
      lastHandledCueId = snapshot.lastCue.id;
      if (!isInitialSync) {
        triggerFeedbackCue(snapshot.lastCue.type);
      }
    }

    // Stapel-Wechsel-Schutz beim Hold-to-Arm
    if (snapshot.phase === "PLAYING" && armActive && snapshot.pileVersion !== armStartPileVersion) {
      armSuppressedByPile = true;
      triggerFeedbackCue("cancel");
      renderArmPadUI();
    }
    if (prevPhase !== snapshot.phase) {
      if (snapshot.phase !== "PLAYING") resetArmPointer(false);
      if (snapshot.phase !== "SYNC_READY") resetSyncPointer(false);
    }

    const isSlowMo = snapshot.options && snapshot.options.gracePeriodMs > 300;
    const isPcSync = snapshot.options && snapshot.options.syncToggleMode;

    dom.roomPhasePill.textContent = snapshot.phase;
    dom.roomSlowMoPill.classList.toggle("hidden", !isSlowMo);
    dom.roomPcSyncPill.classList.toggle("hidden", !isPcSync);
    dom.pileSlowMoBadge.classList.toggle("hidden", !isSlowMo);
    dom.diagGraceLabel.innerHTML = "Grace: <code>" + snapshot.options.gracePeriodMs + " ms</code>";
    dom.btnHostToLobby.classList.toggle("hidden", currentRole !== "host" || snapshot.phase === "LOBBY");

    const inLobby = snapshot.phase === "LOBBY";
    dom.stageLobby.classList.toggle("hidden", !inLobby);
    dom.stageGame.classList.toggle("hidden", inLobby);

    if (snapshot.lastBanner && !inLobby) {
      showGameBanner(snapshot.lastBanner);
    }

    if (inLobby) {
      renderLobby(snapshot);
    } else {
      renderGame(snapshot);
    }

    updateReconnectBanner();
    renderHostEvents(snapshot.events);
  }

  function renderLobby(snapshot) {
    const connectedCount = snapshot.players.filter(function (p) { return p.connected; }).length;
    dom.lobbyPlayerCount.textContent = String(connectedCount);

    const cfg = global.TMNHost.GAME_CONFIGS[connectedCount];
    if (cfg) {
      dom.lobbyConfigPill.textContent = "Ziel Lvl " + cfg.targetLevel + " · " + cfg.lives + " Leben · " + cfg.stars + " ★";
      dom.lobbyConfigPill.className = "pill pill-ok";
    } else {
      dom.lobbyConfigPill.textContent = "Mind. 2 Spieler nötig";
      dom.lobbyConfigPill.className = "pill pill-muted";
    }

    if (currentRole === "host") {
      dom.btnStartGame.disabled = connectedCount < global.TMNHost.MIN_PLAYERS;
      dom.btnStartGame.textContent = connectedCount < global.TMNHost.MIN_PLAYERS
        ? "Spiel starten (mind. 2 Spieler)"
        : "Spiel starten (" + connectedCount + " Spieler)";
    }

    dom.lobbyPlayersGrid.innerHTML = "";
    snapshot.players.forEach(function (p) {
      const card = document.createElement("article");
      card.className = "player-card" + (!p.connected ? " is-offline" : "");
      const isMe = p.id === myPlayerId;
      const badges = [];
      if (p.isHost) badges.push('<span class="pill pill-olive">Host</span>');
      if (isMe) badges.push('<span class="pill pill-muted">Du</span>');

      card.innerHTML =
        '<div class="player-top">' +
          '<div class="player-name">' + escapeHtml(p.name) + " " + badges.join(" ") + '</div>' +
          (p.connected ? '<span class="pill pill-ok">Online</span>' : '<span class="pill pill-danger">Offline</span>') +
        '</div>' +
        '<div class="player-metrics">' +
          '<div>Ping: <strong>' + escapeHtml(p.isHost ? "0 ms" : formatMs(p.rttMs)) + '</strong></div>' +
          '<div>Offset: <strong>' + escapeHtml(p.isHost ? "0 ms" : formatSignedMs(p.offsetMs)) + '</strong></div>' +
        '</div>';
      dom.lobbyPlayersGrid.appendChild(card);
    });
  }

  function renderGame(snapshot) {
    dom.hudLevel.textContent = snapshot.level + " / " + snapshot.targetLevel;
    dom.hudLives.textContent = "♥ " + snapshot.lives + " / " + snapshot.maxLives;
    dom.hudStars.textContent = "★ " + snapshot.stars + " / " + snapshot.maxStars;
    dom.hudCardsLeft.textContent = String(snapshot.remainingCards);

    const voterSet = new Set(snapshot.shurikenVote ? snapshot.shurikenVote.voters : []);

    dom.gamePlayersGrid.innerHTML = "";
    snapshot.players.forEach(function (p) {
      const tile = document.createElement("div");
      const showReady = snapshot.phase === "SYNC_READY" && p.connected && p.readyHeld;
      const showArmed = snapshot.phase === "PLAYING" && p.connected && p.armed;
      const showVoted = snapshot.phase === "PLAYING" && p.connected && voterSet.has(p.id);
      tile.className = "gp-tile" +
        (!p.connected ? " is-offline" : "") +
        (showArmed ? " is-armed" : "") +
        (showReady ? " is-ready" : "") +
        (showVoted && !showArmed ? " is-voted" : "");

      const isMe = p.id === myPlayerId;
      let flagText = "Wartet";
      if (!p.connected) {
        flagText = "GETRENNT";
      } else if (snapshot.phase === "SYNC_READY") {
        flagText = p.readyHeld ? "Hand drauf" : "Noch offen";
      } else if (snapshot.phase === "PLAYING") {
        if (p.armed) flagText = "FINGER DRAUF";
        else if (showVoted) flagText = "★ Zugestimmt";
        else if (p.cardCount === 0) flagText = "Fertig";
        else flagText = "Bereit";
      } else {
        flagText = p.cardCount + " K.";
      }

      tile.innerHTML =
        '<div class="gp-head">' +
          '<span class="gp-name">' + escapeHtml(p.name) + (isMe ? " (Du)" : "") + '</span>' +
          '<span class="pill pill-muted">' + p.cardCount + ' K.</span>' +
        '</div>' +
        '<div class="gp-sub">' +
          '<span>' + escapeHtml(p.isHost ? "Host" : formatMs(p.rttMs)) + '</span>' +
          '<span>' + escapeHtml(p.isHost ? "Ref" : formatSignedMs(p.offsetMs)) + '</span>' +
        '</div>' +
        '<div class="gp-flag">' + flagText + '</div>';

      // Host kann dauerhaft getrennte Spieler manuell entfernen
      if (currentRole === "host" && !p.isHost && !p.connected) {
        const kickBtn = document.createElement("button");
        kickBtn.type = "button";
        kickBtn.className = "btn btn-danger btn-xs";
        kickBtn.textContent = "Entfernen";
        kickBtn.addEventListener("click", function () {
          if (host) host.removeOfflinePlayer(p.id);
        });
        tile.appendChild(kickBtn);
      }

      dom.gamePlayersGrid.appendChild(tile);
    });

    dom.panelSyncReady.classList.toggle("hidden", snapshot.phase !== "SYNC_READY");
    dom.panelPlaying.classList.toggle("hidden", snapshot.phase !== "PLAYING");
    dom.panelShuriken.classList.toggle("hidden", snapshot.phase !== "SHURIKEN_RESOLVE");
    dom.panelMistake.classList.toggle("hidden", snapshot.phase !== "MISTAKE_PAUSE");
    dom.panelLevelClear.classList.toggle("hidden", snapshot.phase !== "LEVEL_CLEAR");
    dom.panelEnd.classList.toggle("hidden", snapshot.phase !== "VICTORY" && snapshot.phase !== "GAME_OVER");

    const myHand = snapshot.you ? snapshot.you.hand : [];
    const myPending = snapshot.you ? snapshot.you.pendingCard : null;

    if (snapshot.phase === "SYNC_READY") {
      dom.syncTitle.textContent = "Level " + snapshot.level + " – Synchronisieren";
      const isToggle = snapshot.options.syncToggleMode;
      dom.syncModePill.textContent = isToggle ? "Klick-Einrasten (PC-Test)" : "Hold-to-Sync (1,0 s)";
      dom.syncInstructions.textContent = isToggle
        ? "PC-Test aktiv: In jedem Tab einmal klicken zum Einrasten. Sobald alle eingerastet sind, startet das Level nach 1,0 s."
        : "Schaut euch eure Karten an (keine Absprache!). Dann legen alle gleichzeitig den Finger auf das Feld und halten 1 Sekunde gedrückt.";
      renderHandCards(dom.syncHandCards, myHand, null);
      renderSyncPadUI(snapshot);
    } else if (snapshot.phase === "PLAYING") {
      dom.pileCountPill.textContent = snapshot.pile.length + " gespielt";
      if (snapshot.pile.length > 0) {
        const top = snapshot.pile[snapshot.pile.length - 1];
        dom.pileTopCard.textContent = String(top.card);
        dom.pileTopCard.classList.remove("is-empty");
        dom.pileHistory.innerHTML = "";
        snapshot.pile.slice(-12).forEach(function (item) {
          const mc = document.createElement("span");
          mc.className = "mini-card";
          mc.textContent = String(item.card);
          mc.title = item.playerName;
          dom.pileHistory.appendChild(mc);
        });
      } else {
        dom.pileTopCard.textContent = "--";
        dom.pileTopCard.classList.add("is-empty");
        dom.pileHistory.innerHTML = '<span class="muted small-note">Noch keine Karte gelegt</span>';
      }

      renderShurikenBar(snapshot);
      dom.handPendingPill.classList.toggle("hidden", myPending === null);
      renderHandCards(dom.playingHandCards, myHand, myPending);
      renderArmPadUI();
    } else if (snapshot.phase === "SHURIKEN_RESOLVE" && snapshot.lastShuriken) {
      const s = snapshot.lastShuriken;
      dom.shurikenResolveSummary.textContent = "Einstimmig angenommen (Vorschlag: " + s.proposerName +
        "). Jeder Spieler hat seine niedrigste Karte offen abgelegt.";
      renderDiscardList(dom.shurikenDiscardedList, s.discarded, "shuriken-chip");
      dom.shurikenResolveMeta.textContent = "Verbleibende Wurfsterne: " + s.starsLeft + " / " + snapshot.maxStars +
        " · Noch offene Karten im Level: " + s.remainingCards;
      dom.btnShurikenContinue.textContent = s.remainingCards === 0 ? "Level abschließen" : "Weiter";
      dom.btnShurikenContinue.classList.toggle("hidden", currentRole !== "host");
      dom.shurikenWaitHint.classList.toggle("hidden", currentRole === "host");
    } else if (snapshot.phase === "MISTAKE_PAUSE" && snapshot.lastMistake) {
      const m = snapshot.lastMistake;
      dom.mistakeSummary.textContent = m.playedByName + " spielte " + m.playedCard +
        ", obwohl noch niedrigere Karten im Spiel waren.";
      if (m.alsoSorted && m.alsoSorted.length > 1) {
        dom.mistakeExtra.textContent = "Im Grace-Puffer lagen gleichzeitig: " + m.alsoSorted.join(" → ") +
          " (Stapel davor: " + m.prevPileTop + ").";
        dom.mistakeExtra.classList.remove("hidden");
      } else {
        dom.mistakeExtra.classList.add("hidden");
      }
      dom.mistakePlayedCard.textContent = String(m.playedCard);
      renderDiscardList(dom.mistakeDiscardedList, m.discarded, "discard-chip");
      dom.mistakeLivesLeft.textContent = "Verbleibende Leben: " + m.livesLeft + " / " + snapshot.maxLives;
      dom.btnMistakeContinue.classList.toggle("hidden", currentRole !== "host");
      dom.mistakeWaitHint.classList.toggle("hidden", currentRole === "host");
    } else if (snapshot.phase === "LEVEL_CLEAR" && snapshot.lastReward) {
      dom.clearTitle.textContent = "Level " + snapshot.lastReward.completedLevel + " geschafft!";
      dom.clearReward.textContent = snapshot.lastReward.text;
      dom.clearMeta.textContent = "Leben: " + snapshot.lives + "/" + snapshot.maxLives +
        " · Wurfsterne: " + snapshot.stars + "/" + snapshot.maxStars +
        " · Grace-Saves: " + snapshot.stats.graceSaves;
      dom.btnNextLevel.textContent = "Level " + (snapshot.lastReward.completedLevel + 1) + " starten";
      dom.btnNextLevel.classList.toggle("hidden", currentRole !== "host");
      dom.clearWaitHint.classList.toggle("hidden", currentRole === "host");
    } else if (snapshot.phase === "VICTORY" || snapshot.phase === "GAME_OVER") {
      const won = snapshot.phase === "VICTORY";
      dom.panelEnd.className = "panel stage-card " + (won ? "victory-panel" : "gameover-panel");
      dom.endTitle.textContent = won ? "Sieg! Alle Level gemeistert!" : "Game Over – Keine Leben mehr";
      dom.endSubtitle.textContent = won
        ? "Teamleistung über alle " + snapshot.targetLevel + " Level hinweg!"
        : "Ausgeschieden in Level " + snapshot.level + " von " + snapshot.targetLevel + ".";

      if (!won && snapshot.lastMistake) {
        dom.endMistakeBox.classList.remove("hidden");
        dom.endMistakeText.textContent = snapshot.lastMistake.playedByName +
          " spielte " + snapshot.lastMistake.playedCard + " – abgeworfene Karten:";
        renderDiscardList(dom.endMistakeDiscarded, snapshot.lastMistake.discarded, "discard-chip");
      } else {
        dom.endMistakeBox.classList.add("hidden");
      }

      dom.endStatLevel.textContent = snapshot.level + " / " + snapshot.targetLevel;
      dom.endStatLives.textContent = snapshot.lives + " / " + snapshot.maxLives;
      dom.endStatMistakes.textContent = String(snapshot.stats.mistakes);
      dom.endStatSaves.textContent = String(snapshot.stats.graceSaves);

      dom.endHostActions.classList.toggle("hidden", currentRole !== "host");
      dom.endWaitHint.classList.toggle("hidden", currentRole === "host");
    }
  }

  function renderShurikenBar(snapshot) {
    const vote = snapshot.shurikenVote;
    const totalPlayers = snapshot.players.length;
    const anyOffline = snapshot.players.some(function (p) { return !p.connected; });

    if (vote) {
      dom.shurikenIdle.classList.add("hidden");
      dom.shurikenVoteBox.classList.remove("hidden");

      const myVoted = vote.voters.indexOf(myPlayerId) !== -1;
      const isProposer = vote.proposerId === myPlayerId;
      dom.shurikenVoteTitle.textContent = vote.proposerName + " schlägt Wurfstern vor";
      dom.shurikenVoteCount.textContent = vote.voters.length + " / " + totalPlayers;
      dom.shurikenVoteSub.textContent = anyOffline
        ? "Warte auf Reconnect getrennter Spieler für Einstimmigkeit."
        : (myVoted
            ? "Du hast zugestimmt – warte auf die übrigen Mitspieler …"
            : "Stimme zu, damit alle ihre niedrigste Karte offen ablegen.");

      dom.btnShurikenYes.disabled = myVoted;
      dom.btnShurikenYes.textContent = myVoted ? "Zugestimmt ✓" : "Zustimmen (★)";
      dom.btnShurikenNo.textContent = isProposer ? "Zurückziehen" : "Ablehnen";
    } else {
      dom.shurikenVoteBox.classList.add("hidden");
      dom.shurikenIdle.classList.remove("hidden");

      const canPropose = snapshot.stars > 0 && snapshot.remainingCards > 0 && !anyOffline;
      dom.btnProposeShuriken.disabled = !canPropose;
      dom.btnProposeShuriken.textContent = snapshot.stars > 0
        ? "Wurfstern vorschlagen (" + snapshot.stars + " ★)"
        : "Keine Wurfsterne";
      dom.shurikenIdleSub.textContent = snapshot.stars > 0
        ? "Einstimmige Abstimmung: Alle legen ihre niedrigste Karte offen ab."
        : "Nächster Wurfstern nach Level 2, 5 oder 8.";
    }
  }

  function updateSyncStatsUI() {
    if (!session) return;
    const stats = session.getSyncStats();
    dom.statRtt.textContent = currentRole === "host" ? "0 ms (Host)" : formatMs(stats.rttMs);
    dom.diagSummaryRtt.textContent = currentRole === "host" ? "Host · 0 ms" : formatMs(stats.rttMs);
    dom.statOffset.textContent = currentRole === "host" ? "0 ms (Ref)" : formatSignedMs(stats.offsetMs);
    dom.statSamples.textContent = stats.sampleCount + " / " + stats.targetSamples;
    if (currentRole === "host") {
      dom.statNextSync.textContent = "Referenz";
    } else if (stats.nextSyncAt) {
      const rem = Math.max(0, Math.ceil((stats.nextSyncAt - Date.now()) / 1000));
      dom.statNextSync.textContent = rem + " s";
    } else {
      dom.statNextSync.textContent = "-- s";
    }
  }

  function updateSyncProgressBar() {
    if (!latestSnapshot || latestSnapshot.phase !== "SYNC_READY" || !latestSnapshot.syncHoldStartedAt) {
      dom.syncProgressBar.style.width = "0%";
      return;
    }
    const estHostNow = session ? session.getEstimatedHostNow() : Date.now();
    const elapsed = Math.max(0, estHostNow - latestSnapshot.syncHoldStartedAt);
    const pct = Math.min(100, Math.round((elapsed / latestSnapshot.syncHoldDurationMs) * 100));
    dom.syncProgressBar.style.width = pct + "%";
  }

  function startUILoop() {
    stopUILoop();
    uiTimerId = global.setInterval(function () {
      const localNow = Date.now();
      dom.clockLocal.textContent = formatClock(localNow);
      dom.clockEstHost.textContent = formatClock(session ? session.getEstimatedHostNow() : localNow);
      updateSyncStatsUI();
      updateSyncProgressBar();
    }, 60);
  }

  function stopUILoop() {
    if (uiTimerId !== null) {
      global.clearInterval(uiTimerId);
      uiTimerId = null;
    }
  }

  /* ------------------------------
   * SYNC_READY Pad
   * ------------------------------ */
  function sendReadyHold(held) {
    syncHeldLocal = held;
    if (currentRole === "host" && host) {
      host.setHostReadyHold(held);
    } else if (currentRole === "client" && session) {
      session.sendToHost({ type: "READY_HOLD", held: held });
    }
  }

  function renderSyncPadUI(snapshot) {
    const readyCount = snapshot.players.filter(function (p) { return p.connected && p.readyHeld; }).length;
    const total = snapshot.players.length;
    const me = snapshot.players.find(function (p) { return p.id === myPlayerId; });
    const myReady = Boolean(me && me.readyHeld);
    const isToggle = snapshot.options.syncToggleMode;

    dom.syncPad.classList.remove("is-ready", "is-armed");
    if (myReady) {
      dom.syncPad.classList.add("is-ready");
      dom.syncPad.setAttribute("aria-pressed", "true");
      dom.syncPadTitle.textContent = snapshot.syncHoldStartedAt
        ? "Alle bereit – Fokus! Level startet …"
        : (isToggle ? "Eingerastet (Klick hebt auf)" : "Hand liegt auf – weiter halten!");
    } else {
      dom.syncPad.setAttribute("aria-pressed", "false");
      dom.syncPadTitle.textContent = isToggle ? "Klicken zum Einrasten (Bereit)" : "Hand auflegen & halten";
    }
    dom.syncPadSub.textContent = "Bereit: " + readyCount + " / " + total;
  }

  function resetSyncPointer(sendRelease) {
    const wasHeld = syncPointerId !== null || syncHeldLocal;
    syncPointerId = null;
    syncHeldLocal = false;
    if (sendRelease && wasHeld && latestSnapshot && latestSnapshot.phase === "SYNC_READY" && !latestSnapshot.options.syncToggleMode) {
      sendReadyHold(false);
    }
  }

  function bindSyncPadEvents() {
    const pad = dom.syncPad;
    pad.addEventListener("contextmenu", function (e) { e.preventDefault(); });

    pad.addEventListener("pointerdown", function (e) {
      ensureAudioContext();
      if (!latestSnapshot || latestSnapshot.phase !== "SYNC_READY") return;
      if (e.button !== undefined && e.button !== 0 && e.pointerType === "mouse") return;
      e.preventDefault();

      if (latestSnapshot.options.syncToggleMode) {
        const me = latestSnapshot.players.find(function (p) { return p.id === myPlayerId; });
        const nextVal = !(me && me.readyHeld);
        if (nextVal) triggerFeedbackCue("arm");
        sendReadyHold(nextVal);
        return;
      }

      if (syncPointerId !== null) return;
      syncPointerId = e.pointerId;
      try { pad.setPointerCapture(e.pointerId); } catch (_err) { /* noop */ }
      triggerFeedbackCue("arm");
      sendReadyHold(true);
    });

    function endHold(e) {
      if (!latestSnapshot || latestSnapshot.options.syncToggleMode) return;
      if (e.pointerId !== syncPointerId) return;
      syncPointerId = null;
      sendReadyHold(false);
    }

    pad.addEventListener("pointerup", endHold);
    pad.addEventListener("pointercancel", endHold);
    pad.addEventListener("lostpointercapture", endHold);
  }

  /* ------------------------------
   * PLAYING Pad (Hold-to-Arm inkl. deutlichem Abbruch-Feedback)
   * ------------------------------ */
  function isPointInsideEl(el, clientX, clientY) {
    const rect = el.getBoundingClientRect();
    return clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom;
  }

  function getMyLowestCard() {
    if (!latestSnapshot || !latestSnapshot.you) return null;
    if (latestSnapshot.you.pendingCard !== null && latestSnapshot.you.pendingCard !== undefined) return null;
    const hand = latestSnapshot.you.hand;
    return (hand && hand.length > 0) ? hand[0] : null;
  }

  function sendArmState(armed) {
    if (currentRole === "host" && host) {
      host.setHostArm(armed);
    } else if (currentRole === "client" && session) {
      session.sendToHost({ type: "ARM_STATE", armed: armed });
    }
  }

  function sendPlayCard(card) {
    const estHostPlayTime = session ? session.getEstimatedHostNow() : Date.now();
    if (currentRole === "host" && host) {
      host.playHostCard(card);
    } else if (currentRole === "client" && session) {
      session.sendToHost({ type: "PLAY_CARD", card: card, clientPlayTime: estHostPlayTime });
    }
  }

  function triggerAbortFeedback(reasonText) {
    armAbortFlashUntil = Date.now() + 950;
    armAbortFlashReason = reasonText || "Zug abgebrochen – Karte bleibt auf der Hand";
    triggerFeedbackCue("cancel");
    showLocalGameBanner("cancel", armAbortFlashReason, 1400);
    renderArmPadUI();

    if (armAbortFlashTimer !== null) global.clearTimeout(armAbortFlashTimer);
    armAbortFlashTimer = global.setTimeout(() => {
      armAbortFlashTimer = null;
      armAbortFlashUntil = 0;
      renderArmPadUI();
    }, 980);
  }

  function renderArmPadUI() {
    const pad = dom.armPad;
    const lowest = getMyLowestCard();
    const myPending = latestSnapshot && latestSnapshot.you ? latestSnapshot.you.pendingCard : null;

    pad.classList.remove("is-armed", "is-cancel", "is-disabled", "is-abort-flash");

    if (myPending !== null && myPending !== undefined) {
      pad.classList.add("is-disabled");
      pad.setAttribute("aria-pressed", "false");
      dom.armPadTitle.textContent = "Karte " + myPending + " wird geprüft …";
      dom.armPadSub.textContent = "Grace-Period läuft";
      return;
    }

    if (lowest === null) {
      pad.classList.add("is-disabled");
      pad.setAttribute("aria-pressed", "false");
      dom.armPadTitle.textContent = "Keine Karten mehr";
      dom.armPadSub.textContent = "Warte auf das Team";
      return;
    }

    if (!armActive && Date.now() < armAbortFlashUntil) {
      pad.classList.add("is-abort-flash");
      pad.setAttribute("aria-pressed", "false");
      dom.armPadTitle.textContent = "ABGEBROCHEN – " + lowest + " bleibt auf der Hand";
      dom.armPadSub.textContent = armAbortFlashReason;
      return;
    }

    if (!armActive) {
      pad.setAttribute("aria-pressed", "false");
      dom.armPadTitle.textContent = "Niedrigste Karte spielen (" + lowest + ")";
      dom.armPadSub.textContent = "Halten = Finger drauf · Loslassen = Legen";
    } else if (armSuppressedByPile) {
      pad.classList.add("is-cancel");
      pad.setAttribute("aria-pressed", "true");
      dom.armPadTitle.textContent = "Stapel aktualisiert – loslassen";
      dom.armPadSub.textContent = "Sicherheits-Abbruch (neu auflegen für " + lowest + ")";
    } else if (armInside) {
      pad.classList.add("is-armed");
      pad.setAttribute("aria-pressed", "true");
      dom.armPadTitle.textContent = "ARMED – Loslassen legt die " + lowest;
      dom.armPadSub.textContent = "ARM_STATE: true | Wegziehen = Abbruch";
    } else {
      pad.classList.add("is-cancel");
      pad.setAttribute("aria-pressed", "true");
      dom.armPadTitle.textContent = "Außerhalb – Loslassen bricht ab";
      dom.armPadSub.textContent = "Zurückziehen zum Ablegen der " + lowest;
    }
  }

  function resetArmPointer(sendCancel, abortReason) {
    const wasArmed = armActive;
    armPointerId = null;
    armActive = false;
    armInside = false;
    armSuppressedByPile = false;
    renderArmPadUI();
    if (wasArmed && sendCancel && latestSnapshot && latestSnapshot.phase === "PLAYING") {
      sendArmState(false);
      if (abortReason) triggerAbortFeedback(abortReason);
    }
  }

  function bindArmPadEvents() {
    const pad = dom.armPad;
    pad.addEventListener("contextmenu", function (e) { e.preventDefault(); });

    pad.addEventListener("pointerdown", function (e) {
      ensureAudioContext();
      if (!latestSnapshot || latestSnapshot.phase !== "PLAYING") return;
      if (getMyLowestCard() === null) return;
      if (e.button !== undefined && e.button !== 0 && e.pointerType === "mouse") return;
      if (armPointerId !== null) return;
      e.preventDefault();

      armAbortFlashUntil = 0;
      armPointerId = e.pointerId;
      armActive = true;
      armInside = true;
      armSuppressedByPile = false;
      armStartPileVersion = latestSnapshot.pileVersion;
      try { pad.setPointerCapture(e.pointerId); } catch (_err) { /* noop */ }
      triggerFeedbackCue("arm");
      renderArmPadUI();
      sendArmState(true);
    });

    pad.addEventListener("pointermove", function (e) {
      if (e.pointerId !== armPointerId || !armActive) return;
      const nowInside = isPointInsideEl(pad, e.clientX, e.clientY);
      if (nowInside !== armInside) {
        armInside = nowInside;
        renderArmPadUI();
      }
    });

    pad.addEventListener("pointerup", function (e) {
      if (e.pointerId !== armPointerId) return;
      const inside = isPointInsideEl(pad, e.clientX, e.clientY);
      const suppressed = armSuppressedByPile;
      const cardToPlay = getMyLowestCard();

      armPointerId = null;
      armActive = false;
      armInside = false;
      armSuppressedByPile = false;
      renderArmPadUI();

      if (inside && !suppressed && cardToPlay !== null) {
        sendPlayCard(cardToPlay);
      } else {
        sendArmState(false);
        const reason = suppressed
          ? "Stapel-Wechsel-Schutz: Karte blieb auf der Hand"
          : "Abgebrochen (außerhalb losgelassen) – Karte bleibt auf der Hand";
        triggerAbortFeedback(reason);
      }
    });

    pad.addEventListener("pointercancel", function (e) {
      if (e.pointerId !== armPointerId) return;
      resetArmPointer(true, "Eingabe unterbrochen – Karte bleibt auf der Hand");
    });

    pad.addEventListener("lostpointercapture", function (e) {
      if (e.pointerId !== armPointerId) return;
      resetArmPointer(true, "Fokus verloren – Karte bleibt auf der Hand");
    });

    global.addEventListener("blur", function () {
      if (armActive) resetArmPointer(true, "Tab gewechselt – Zug abgebrochen");
      if (syncPointerId !== null) resetSyncPointer(true);
    });
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) {
        if (armActive) resetArmPointer(true, "Tab im Hintergrund – Zug abgebrochen");
        if (syncPointerId !== null) resetSyncPointer(true);
      } else if (wakeLockWanted && currentRole !== null) {
        // Wake Lock nach Rueckkehr in den Tab automatisch wieder anfordern
        requestWakeLock(true);
      }
    });
  }

  /* ------------------------------
   * Screen Wake Lock (Auto + Manueller Toggle)
   * ------------------------------ */
  function updateWakeLockButtonUI() {
    if (!("wakeLock" in navigator)) {
      dom.btnWakeLock.textContent = "Wake: N/V";
      dom.btnWakeLock.classList.remove("btn-active");
      return;
    }
    if (wakeLockSentinel) {
      dom.btnWakeLock.textContent = "Wake: An";
      dom.btnWakeLock.classList.add("btn-active");
    } else {
      dom.btnWakeLock.textContent = "Wake: Aus";
      dom.btnWakeLock.classList.remove("btn-active");
    }
  }

  async function requestWakeLock(silent) {
    if (!("wakeLock" in navigator)) {
      updateWakeLockButtonUI();
      if (!silent) {
        showFeedback(dom.roomFeedback, "warn", "Screen Wake Lock wird hier nicht unterstützt (erfordert HTTPS oder localhost).");
      }
      return;
    }
    if (wakeLockSentinel) {
      updateWakeLockButtonUI();
      return;
    }
    try {
      wakeLockSentinel = await navigator.wakeLock.request("screen");
      wakeLockSentinel.addEventListener("release", function () {
        wakeLockSentinel = null;
        updateWakeLockButtonUI();
      });
      updateWakeLockButtonUI();
    } catch (_err) {
      updateWakeLockButtonUI();
      if (!silent) {
        showFeedback(dom.roomFeedback, "warn", "Wake Lock konnte nicht aktiviert werden.");
      }
    }
  }

  async function toggleWakeLock() {
    if (wakeLockSentinel) {
      wakeLockWanted = false;
      await releaseWakeLock();
    } else {
      wakeLockWanted = true;
      await requestWakeLock(false);
    }
  }

  async function releaseWakeLock() {
    if (wakeLockSentinel) {
      try { await wakeLockSentinel.release(); } catch (_err) { /* noop */ }
      wakeLockSentinel = null;
    }
    updateWakeLockButtonUI();
  }

  async function copyText(text, successMsg) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        showFeedback(dom.roomFeedback, "ok", successMsg);
        return;
      }
    } catch (_err) { /* fallback */ }
    showFeedback(dom.roomFeedback, "info", "Bitte manuell kopieren: " + text);
  }

  /* ------------------------------
   * Init
   * ------------------------------ */
  function init() {
    dom.statusDot = $("global-status-dot");
    dom.peerLibStatus = $("peerjs-lib-status");
    dom.viewLobby = $("view-lobby");
    dom.viewRoom = $("view-room");

    dom.playerName = $("input-player-name");
    dom.roomCodeInput = $("input-room-code");
    dom.mockSettingsLobby = $("mock-settings-lobby");
    dom.mockSettingsRoom = $("mock-settings-room");
    dom.lagLobbyInput = $("input-mock-lag-lobby");
    dom.lagLobbyVal = $("mock-lag-lobby-val");
    dom.rttLobbyVal = $("mock-rtt-lobby-val");
    dom.lagRoomInput = $("input-mock-lag-room");
    dom.lagRoomVal = $("mock-lag-room-val");
    dom.rttRoomVal = $("mock-rtt-room-val");

    dom.btnCreate = $("btn-create-room");
    dom.btnJoin = $("btn-join-room");
    dom.lobbyFeedback = $("lobby-feedback");

    dom.roomCodeBtn = $("btn-copy-code");
    dom.roomModePill = $("room-mode-pill");
    dom.roomRolePill = $("room-role-pill");
    dom.roomPhasePill = $("room-phase-pill");
    dom.roomConnPill = $("room-conn-pill");
    dom.roomSlowMoPill = $("room-slowmo-pill");
    dom.roomPcSyncPill = $("room-pcsync-pill");
    dom.btnCopyLink = $("btn-copy-link");
    dom.btnToggleSound = $("btn-toggle-sound");
    dom.btnToggleVib = $("btn-toggle-vib");
    dom.btnWakeLock = $("btn-wake-lock");
    dom.btnLeave = $("btn-leave-room");
    dom.roomFeedback = $("room-feedback");

    dom.reconnectBanner = $("reconnect-banner");
    dom.reconnectTitle = $("reconnect-title");
    dom.reconnectDetail = $("reconnect-detail");
    dom.btnReconnectNow = $("btn-reconnect-now");
    dom.btnReconnectLeave = $("btn-reconnect-leave");

    dom.stageLobby = $("stage-lobby");
    dom.lobbyPlayerCount = $("lobby-player-count");
    dom.lobbyConfigPill = $("lobby-config-pill");
    dom.lobbyPlayersGrid = $("lobby-players-grid");
    dom.btnStartGame = $("btn-start-game");
    dom.clientWaitHint = $("client-wait-hint");
    dom.hostTestOptions = $("host-test-options");
    dom.optSyncToggle = $("opt-sync-toggle");
    dom.optGraceMs = $("opt-grace-ms");

    dom.stageGame = $("stage-game");
    dom.hudLevel = $("hud-level");
    dom.hudLives = $("hud-lives");
    dom.hudStars = $("hud-stars");
    dom.hudCardsLeft = $("hud-cards-left");
    dom.gameBanner = $("game-banner");
    dom.gamePlayersGrid = $("game-players-grid");

    dom.panelSyncReady = $("panel-sync-ready");
    dom.syncTitle = $("sync-title");
    dom.syncModePill = $("sync-mode-pill");
    dom.syncInstructions = $("sync-instructions");
    dom.syncProgressBar = $("sync-progress-bar");
    dom.syncPad = $("sync-pad");
    dom.syncPadTitle = $("sync-pad-title");
    dom.syncPadSub = $("sync-pad-sub");
    dom.syncHandCards = $("sync-hand-cards");

    dom.panelPlaying = $("panel-playing");
    dom.pileSlowMoBadge = $("pile-slowmo-badge");
    dom.pileCountPill = $("pile-count-pill");
    dom.pileTopCard = $("pile-top-card");
    dom.pileHistory = $("pile-history");
    dom.shurikenIdle = $("shuriken-idle");
    dom.shurikenIdleSub = $("shuriken-idle-sub");
    dom.btnProposeShuriken = $("btn-propose-shuriken");
    dom.shurikenVoteBox = $("shuriken-vote-box");
    dom.shurikenVoteTitle = $("shuriken-vote-title");
    dom.shurikenVoteCount = $("shuriken-vote-count");
    dom.shurikenVoteSub = $("shuriken-vote-sub");
    dom.btnShurikenYes = $("btn-shuriken-yes");
    dom.btnShurikenNo = $("btn-shuriken-no");
    dom.handPendingPill = $("hand-pending-pill");
    dom.playingHandCards = $("playing-hand-cards");
    dom.armPad = $("arm-pad");
    dom.armPadTitle = $("arm-pad-title");
    dom.armPadSub = $("arm-pad-sub");

    dom.panelShuriken = $("panel-shuriken");
    dom.shurikenResolveSummary = $("shuriken-resolve-summary");
    dom.shurikenDiscardedList = $("shuriken-discarded-list");
    dom.shurikenResolveMeta = $("shuriken-resolve-meta");
    dom.btnShurikenContinue = $("btn-shuriken-continue");
    dom.shurikenWaitHint = $("shuriken-wait-hint");

    dom.panelMistake = $("panel-mistake");
    dom.mistakeSummary = $("mistake-summary");
    dom.mistakeExtra = $("mistake-extra");
    dom.mistakePlayedCard = $("mistake-played-card");
    dom.mistakeDiscardedList = $("mistake-discarded-list");
    dom.mistakeLivesLeft = $("mistake-lives-left");
    dom.btnMistakeContinue = $("btn-mistake-continue");
    dom.mistakeWaitHint = $("mistake-wait-hint");

    dom.panelLevelClear = $("panel-level-clear");
    dom.clearTitle = $("clear-title");
    dom.clearReward = $("clear-reward");
    dom.clearMeta = $("clear-meta");
    dom.btnNextLevel = $("btn-next-level");
    dom.clearWaitHint = $("clear-wait-hint");

    dom.panelEnd = $("panel-end");
    dom.endTitle = $("end-title");
    dom.endSubtitle = $("end-subtitle");
    dom.endMistakeBox = $("end-mistake-box");
    dom.endMistakeText = $("end-mistake-text");
    dom.endMistakeDiscarded = $("end-mistake-discarded");
    dom.endStatLevel = $("end-stat-level");
    dom.endStatLives = $("end-stat-lives");
    dom.endStatMistakes = $("end-stat-mistakes");
    dom.endStatSaves = $("end-stat-saves");
    dom.endHostActions = $("end-host-actions");
    dom.btnPlayAgain = $("btn-play-again");
    dom.btnBackLobby = $("btn-back-lobby");
    dom.endWaitHint = $("end-wait-hint");

    dom.diagSummaryRtt = $("diag-summary-rtt");
    dom.btnSyncNow = $("btn-sync-now");
    dom.btnSimDisconnect = $("btn-sim-disconnect");
    dom.btnHostToLobby = $("btn-host-to-lobby");
    dom.btnClearLog = $("btn-clear-log");
    dom.statRtt = $("stat-rtt");
    dom.statOffset = $("stat-offset");
    dom.statSamples = $("stat-samples");
    dom.statNextSync = $("stat-next-sync");
    dom.clockLocal = $("clock-local");
    dom.clockEstHost = $("clock-est-host");
    dom.diagGraceLabel = $("diag-grace-label");
    dom.eventLog = $("event-log");

    // Gespeicherte Einstellungen laden
    dom.playerName.value = safeGetStorage(STORAGE_NAME_KEY, "");
    const savedMode = safeGetStorage(STORAGE_MODE_KEY, "peerjs");
    setSelectedMode(savedMode === "mock" ? "mock" : "peerjs");
    soundEnabled = safeGetStorage(STORAGE_SOUND_KEY, "1") !== "0";
    vibEnabled = safeGetStorage(STORAGE_VIB_KEY, "1") !== "0";
    updateFeedbackButtonsUI();
    updateWakeLockButtonUI();

    const params = new URLSearchParams(global.location.search);
    const paramRoom = global.TMNNetwork.sanitizeRoomCode(params.get("room"));
    const paramMode = params.get("mode");
    if (paramRoom) dom.roomCodeInput.value = paramRoom;
    if (paramMode === "mock" || paramMode === "peerjs") setSelectedMode(paramMode);

    updatePeerLibBadge();

    document.querySelectorAll('input[name="transport-mode"]').forEach(function (el) {
      el.addEventListener("change", updateModeUI);
    });
    dom.lagLobbyInput.addEventListener("input", function (e) { syncLagSliders(e.target.value); });
    dom.lagRoomInput.addEventListener("input", function (e) { syncLagSliders(e.target.value); });
    dom.roomCodeInput.addEventListener("input", function (e) {
      e.target.value = global.TMNNetwork.sanitizeRoomCode(e.target.value);
    });
    dom.roomCodeInput.addEventListener("keydown", function (e) {
      if (e.key === "Enter") joinRoom();
    });

    dom.btnCreate.addEventListener("click", createRoom);
    dom.btnJoin.addEventListener("click", joinRoom);
    dom.btnLeave.addEventListener("click", leaveRoom);

    dom.btnToggleSound.addEventListener("click", function () {
      soundEnabled = !soundEnabled;
      safeSetStorage(STORAGE_SOUND_KEY, soundEnabled ? "1" : "0");
      updateFeedbackButtonsUI();
      if (soundEnabled) playSoundCue("play");
    });

    dom.btnToggleVib.addEventListener("click", function () {
      vibEnabled = !vibEnabled;
      safeSetStorage(STORAGE_VIB_KEY, vibEnabled ? "1" : "0");
      updateFeedbackButtonsUI();
      if (vibEnabled) playVibCue("arm");
    });

    dom.btnReconnectNow.addEventListener("click", function () {
      if (currentRole === "client" && isReconnecting) {
        reconnectAttempt = Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1);
        attemptClientReconnect();
      } else if (currentRole === "host" && session) {
        session.reconnectSignaling();
      }
    });
    dom.btnReconnectLeave.addEventListener("click", leaveRoom);

    dom.optSyncToggle.addEventListener("change", function (e) {
      if (host) host.setOptions({ syncToggleMode: e.target.checked });
    });
    dom.optGraceMs.addEventListener("change", function (e) {
      if (host) host.setOptions({ gracePeriodMs: Number(e.target.value) });
    });

    dom.btnStartGame.addEventListener("click", function () {
      ensureAudioContext();
      if (host) host.startNewGame();
    });
    dom.btnProposeShuriken.addEventListener("click", function () {
      ensureAudioContext();
      if (currentRole === "host" && host) {
        host.proposeHostShuriken();
      } else if (currentRole === "client" && session) {
        session.sendToHost({ type: "SHURIKEN_PROPOSE" });
      }
    });
    dom.btnShurikenYes.addEventListener("click", function () {
      ensureAudioContext();
      if (currentRole === "host" && host) {
        host.voteHostShuriken(true);
      } else if (currentRole === "client" && session) {
        session.sendToHost({ type: "SHURIKEN_VOTE", approve: true });
      }
    });
    dom.btnShurikenNo.addEventListener("click", function () {
      ensureAudioContext();
      if (currentRole === "host" && host) {
        host.voteHostShuriken(false);
      } else if (currentRole === "client" && session) {
        session.sendToHost({ type: "SHURIKEN_VOTE", approve: false });
      }
    });
    dom.btnShurikenContinue.addEventListener("click", function () {
      if (host) host.continueAfterShuriken();
    });
    dom.btnMistakeContinue.addEventListener("click", function () {
      if (host) host.continueAfterMistake();
    });
    dom.btnNextLevel.addEventListener("click", function () {
      if (host) host.startNextLevel();
    });
    dom.btnPlayAgain.addEventListener("click", function () {
      if (host) host.startNewGame();
    });
    dom.btnBackLobby.addEventListener("click", function () {
      if (host) host.returnToLobby();
    });
    dom.btnHostToLobby.addEventListener("click", function () {
      if (host) host.returnToLobby();
    });

    dom.btnSyncNow.addEventListener("click", function () {
      if (session) {
        session.triggerClockSyncNow();
        appendLocalLog("info", "Manueller Clock-Sync gestartet (5 Pings) …");
      }
    });
    dom.btnSimDisconnect.addEventListener("click", function () {
      if (currentRole === "client" && session) {
        session.simulateClientDrop();
      }
    });
    dom.btnClearLog.addEventListener("click", function () {
      dom.eventLog.innerHTML = "";
    });
    dom.btnWakeLock.addEventListener("click", toggleWakeLock);

    dom.roomCodeBtn.addEventListener("click", function () {
      copyText(currentRoomCode, "Raum-Code " + currentRoomCode + " kopiert.");
    });
    dom.btnCopyLink.addEventListener("click", function () {
      const url = global.location.origin + global.location.pathname
        + "?room=" + encodeURIComponent(currentRoomCode)
        + "&mode=" + encodeURIComponent(currentMode);
      copyText(url, "Einladungslink kopiert.");
    });

    bindSyncPadEvents();
    bindArmPadEvents();

    global.addEventListener("online", function () {
      if (currentRole === "client" && isReconnecting) {
        appendLocalLog("info", "Netzwerk wieder online – starte Reconnect sofort.");
        attemptClientReconnect();
      } else if (currentRole === "host" && hostSignalingLost && session) {
        session.reconnectSignaling();
      }
    });

    global.addEventListener("beforeunload", function () {
      userInitiatedLeave = true;
      if (host) host.destroy();
      if (session) session.destroy();
    });
  }

  document.addEventListener("DOMContentLoaded", init);
})(window);
