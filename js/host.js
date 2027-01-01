/* The Mind Net - js/host.js (v0.3.0)
 * Autoritativer Host-Zustand & komplette Spielregeln:
 * LOBBY -> SYNC_READY -> PLAYING -> (MISTAKE_PAUSE | SHURIKEN_RESOLVE | LEVEL_CLEAR) -> VICTORY | GAME_OVER
 *
 * Neu in v0.3.0:
 * - Wurfstern-Abstimmungsprozess (SHURIKEN_PROPOSE / SHURIKEN_VOTE / SHURIKEN_RESOLVE)
 * - Graceful Reconnect waehrend laufender Partie ueber clientToken (Handkarten bleiben erhalten)
 * - Ausfuehrlicheres Fehler-Log (inkl. alsoSorted, Stapel-Top und verbleibender Tiefstkarte)
 * - Eindeutige Audio-/Haptik-Cues im Snapshot (kein Doppel-Ausloesen bei Sync-Broadcasts)
 */
(function (global) {
  "use strict";

  const MIN_PLAYERS = 2;
  const MAX_PLAYERS = 4;
  const MAX_EVENTS = 50;
  const MAX_LIVES = 5;
  const MAX_STARS = 3;
  const PLAYTIME_MAX_BACK_MS = 500;
  const DEFAULT_GRACE_MS = 300;
  const SYNC_HOLD_DURATION_MS = 1000;

  const GAME_CONFIGS = {
    2: { targetLevel: 12, lives: 2, stars: 1 },
    3: { targetLevel: 10, lives: 3, stars: 1 },
    4: { targetLevel: 8, lives: 4, stars: 1 }
  };

  const STAR_REWARD_LEVELS = new Set([2, 5, 8]);
  const LIFE_REWARD_LEVELS = new Set([3, 6, 9]);

  function clampClientPlayTime(clientPlayTime, hostNow) {
    const raw = Number(clientPlayTime);
    const minAllowed = hostNow - PLAYTIME_MAX_BACK_MS;
    if (!Number.isFinite(raw)) {
      return { raw: clientPlayTime, clamped: hostNow, wasClamped: true, reason: "ungültig" };
    }
    if (raw < minAllowed) {
      return { raw: raw, clamped: minAllowed, wasClamped: true, reason: "zu alt (>500 ms)" };
    }
    if (raw > hostNow) {
      return { raw: raw, clamped: hostNow, wasClamped: true, reason: "Zukunft (>hostNow)" };
    }
    return { raw: raw, clamped: raw, wasClamped: false, reason: "ok" };
  }

  function sanitizePlayerName(raw, fallback) {
    const cleaned = String(raw || "").trim().replace(/\s+/g, " ").slice(0, 20);
    return cleaned || fallback;
  }

  function randomInt(maxExclusive) {
    if (global.crypto && global.crypto.getRandomValues) {
      const limit = Math.floor(0x100000000 / maxExclusive) * maxExclusive;
      const buf = new Uint32Array(1);
      let x;
      do {
        global.crypto.getRandomValues(buf);
        x = buf[0];
      } while (x >= limit);
      return x % maxExclusive;
    }
    return Math.floor(Math.random() * maxExclusive);
  }

  function buildShuffledDeck() {
    const deck = [];
    for (let i = 1; i <= 100; i++) deck.push(i);
    for (let i = deck.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      const tmp = deck[i];
      deck[i] = deck[j];
      deck[j] = tmp;
    }
    return deck;
  }

  class MindHost {
    constructor(opts) {
      this.roomCode = opts.roomCode;
      this.sendToClient = opts.sendToClient;
      this.onHostSnapshot = opts.onHostSnapshot;
      this.onLog = opts.onLog;

      this.hostPeerId = "HOST";
      this._graceTimerId = null;
      this._syncTimerId = null;
      this._bannerSeq = 0;
      this._cueSeq = 0;

      this.state = {
        version: "0.3.0",
        roomCode: this.roomCode,
        phase: "LOBBY", // LOBBY | SYNC_READY | PLAYING | MISTAKE_PAUSE | SHURIKEN_RESOLVE | LEVEL_CLEAR | VICTORY | GAME_OVER
        players: [],
        events: [],
        options: {
          syncToggleMode: false,
          gracePeriodMs: DEFAULT_GRACE_MS
        },
        level: 0,
        targetLevel: 12,
        lives: 2,
        stars: 1,
        pile: [],
        pileVersion: 0,
        syncHoldStartedAt: null,
        syncHoldDurationMs: SYNC_HOLD_DURATION_MS,
        pendingPlays: [],
        shurikenVote: null,    // { proposerId, proposerName, voters: [id, ...] }
        lastShuriken: null,    // { proposerName, discarded: [{playerId, playerName, card}], starsLeft }
        lastMistake: null,
        lastReward: null,
        lastBanner: null,
        lastCue: null,
        stats: {
          mistakes: 0,
          graceSaves: 0,
          shurikensUsed: 0
        }
      };

      const hostName = sanitizePlayerName(opts.hostName, "Host");
      this.state.players.push(this._createPlayer(this.hostPeerId, hostName, true, "HOST_TOKEN"));
      this._pushEvent("ok", "Raum " + this.roomCode + " eröffnet (" + hostName + " ist Host).");
    }

    _createPlayer(id, name, isHost, token) {
      return {
        id: id,
        token: token || id,
        name: name,
        isHost: Boolean(isHost),
        connected: true,
        disconnectedAt: null,
        armed: false,
        armedSince: null,
        readyHeld: false,
        rttMs: isHost ? 0 : null,
        offsetMs: isHost ? 0 : null,
        sampleCount: isHost ? 5 : 0,
        lastSyncAt: isHost ? Date.now() : null,
        hand: []
      };
    }

    _pushEvent(level, text) {
      const ev = {
        id: Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6),
        time: Date.now(),
        level: level,
        text: text
      };
      this.state.events.unshift(ev);
      if (this.state.events.length > MAX_EVENTS) {
        this.state.events.length = MAX_EVENTS;
      }
      if (typeof this.onLog === "function") {
        this.onLog(level, text);
      }
    }

    _setBanner(kind, text) {
      this._bannerSeq += 1;
      this.state.lastBanner = {
        id: this._bannerSeq,
        kind: kind,
        text: text,
        at: Date.now()
      };
    }

    _emitCue(type) {
      this._cueSeq += 1;
      this.state.lastCue = {
        id: this._cueSeq,
        type: type,
        at: Date.now()
      };
    }

    _findPlayer(peerId) {
      return this.state.players.find(function (p) { return p.id === peerId; }) || null;
    }

    _findPlayerByToken(token) {
      if (!token) return null;
      return this.state.players.find(function (p) { return p.token === token; }) || null;
    }

    _clearTimers() {
      this._clearGraceTimer();
      this._clearSyncTimer();
    }

    _clearGraceTimer() {
      if (this._graceTimerId !== null) {
        global.clearTimeout(this._graceTimerId);
        this._graceTimerId = null;
      }
    }

    _clearSyncTimer() {
      if (this._syncTimerId !== null) {
        global.clearTimeout(this._syncTimerId);
        this._syncTimerId = null;
      }
      this.state.syncHoldStartedAt = null;
    }

    _resetAllArms() {
      for (const p of this.state.players) {
        p.armed = false;
        p.armedSince = null;
      }
    }

    _resetAllReady() {
      for (const p of this.state.players) {
        p.readyHeld = false;
      }
    }

    _countRemainingCards() {
      let total = this.state.pendingPlays.length;
      for (const p of this.state.players) {
        total += p.hand.length;
      }
      return total;
    }

    _findLowestRemainingInHands() {
      let lowest = Infinity;
      for (const p of this.state.players) {
        if (p.hand.length > 0 && p.hand[0] < lowest) {
          lowest = p.hand[0];
        }
      }
      return lowest;
    }

    buildSnapshotFor(recipientId) {
      const me = this._findPlayer(recipientId);
      const pendingByPlayer = new Map();
      let myPendingCard = null;
      for (const entry of this.state.pendingPlays) {
        pendingByPlayer.set(entry.playerId, (pendingByPlayer.get(entry.playerId) || 0) + 1);
        if (entry.playerId === recipientId && myPendingCard === null) {
          myPendingCard = entry.card;
        }
      }

      const vote = this.state.shurikenVote ? {
        proposerId: this.state.shurikenVote.proposerId,
        proposerName: this.state.shurikenVote.proposerName,
        voters: this.state.shurikenVote.voters.slice()
      } : null;

      return {
        version: this.state.version,
        roomCode: this.state.roomCode,
        phase: this.state.phase,
        options: {
          syncToggleMode: this.state.options.syncToggleMode,
          gracePeriodMs: this.state.options.gracePeriodMs
        },
        level: this.state.level,
        targetLevel: this.state.targetLevel,
        lives: this.state.lives,
        maxLives: MAX_LIVES,
        stars: this.state.stars,
        maxStars: MAX_STARS,
        pile: this.state.pile.slice(),
        pileVersion: this.state.pileVersion,
        remainingCards: this._countRemainingCards(),
        syncHoldStartedAt: this.state.syncHoldStartedAt,
        syncHoldDurationMs: this.state.syncHoldDurationMs,
        shurikenVote: vote,
        lastShuriken: this.state.lastShuriken,
        lastMistake: this.state.lastMistake,
        lastReward: this.state.lastReward,
        lastBanner: this.state.lastBanner,
        lastCue: this.state.lastCue,
        stats: {
          mistakes: this.state.stats.mistakes,
          graceSaves: this.state.stats.graceSaves,
          shurikensUsed: this.state.stats.shurikensUsed
        },
        players: this.state.players.map(function (p) {
          return {
            id: p.id,
            name: p.name,
            isHost: p.isHost,
            connected: p.connected,
            disconnectedAt: p.disconnectedAt,
            armed: p.armed,
            readyHeld: p.readyHeld,
            cardCount: p.hand.length + (pendingByPlayer.get(p.id) || 0),
            rttMs: p.rttMs,
            offsetMs: p.offsetMs,
            sampleCount: p.sampleCount,
            lastSyncAt: p.lastSyncAt
          };
        }),
        you: me ? {
          id: me.id,
          name: me.name,
          isHost: me.isHost,
          hand: me.hand.slice(),
          pendingCard: myPendingCard
        } : null,
        events: this.state.events.slice(0, 25)
      };
    }

    broadcast() {
      for (const p of this.state.players) {
        if (!p.connected) continue;
        const snapshot = this.buildSnapshotFor(p.id);
        if (p.isHost) {
          if (typeof this.onHostSnapshot === "function") this.onHostSnapshot(snapshot);
        } else {
          this.sendToClient(p.id, { type: "STATE_SNAPSHOT", state: snapshot });
        }
      }
    }

    handleMessage(fromId, msg) {
      switch (msg.type) {
        case "JOIN":
          this._handleJoin(fromId, msg);
          break;
        case "SYNC_REPORT":
          this._handleSyncReport(fromId, msg);
          break;
        case "READY_HOLD":
          this._handleReadyHold(fromId, msg);
          break;
        case "ARM_STATE":
          this._handleArmState(fromId, msg);
          break;
        case "PLAY_CARD":
          this._handlePlayCard(fromId, msg);
          break;
        case "SHURIKEN_PROPOSE":
          this._handleShurikenPropose(fromId);
          break;
        case "SHURIKEN_VOTE":
          this._handleShurikenVote(fromId, msg);
          break;
      case "FORCE_RESYNC":
        this._handleForceResync(fromId);
        break;
        default:
          break;
      }
    }

    setOptions(partial) {
      if (partial && typeof partial.syncToggleMode === "boolean") {
        this.state.options.syncToggleMode = partial.syncToggleMode;
        this._clearSyncTimer();
        this._resetAllReady();
        this._pushEvent(
          "info",
          "Sync-Modus: " + (partial.syncToggleMode ? "Einrasten (PC-Test)" : "Gleichzeitig halten (Standard)")
        );
      }
      if (partial && typeof partial.gracePeriodMs === "number") {
        const val = partial.gracePeriodMs === 2500 ? 2500 : DEFAULT_GRACE_MS;
        this.state.options.gracePeriodMs = val;
        this._pushEvent("info", "Grace Period gesetzt auf " + val + " ms.");
      }
      this.broadcast();
    }

    startNewGame() {
      // Offline-Leichen aus Lobby vorher aufraeumen
      this.state.players = this.state.players.filter(function (p) { return p.connected; });
      const count = this.state.players.length;
      if (count < MIN_PLAYERS || count > MAX_PLAYERS) {
        this._pushEvent("warn", "Spielstart benötigt 2 bis 4 verbundene Spieler.");
        this.broadcast();
        return false;
      }
      const cfg = GAME_CONFIGS[count];
      this._clearTimers();
      this.state.level = 1;
      this.state.targetLevel = cfg.targetLevel;
      this.state.lives = cfg.lives;
      this.state.stars = cfg.stars;
      this.state.stats = { mistakes: 0, graceSaves: 0, shurikensUsed: 0 };
      this.state.lastMistake = null;
      this.state.lastShuriken = null;
      this.state.lastReward = null;
      this.state.lastBanner = null;
      this.state.shurikenVote = null;
      this.state.pileVersion = 0;

      this._prepareLevel(1);
      this._pushEvent(
        "ok",
        "Neues Spiel gestartet (" + count + " Spieler: Ziel Level " + cfg.targetLevel +
        ", " + cfg.lives + " Leben, " + cfg.stars + " Wurfstern)."
      );
      this.broadcast();
      return true;
    }

    startNextLevel() {
      if (this.state.phase !== "LEVEL_CLEAR") return;
      const nextLvl = this.state.level + 1;
      this.state.level = nextLvl;
      this.state.lastReward = null;
      this.state.lastMistake = null;
      this.state.lastShuriken = null;
      this._prepareLevel(nextLvl);
      this._pushEvent("info", "Level " + nextLvl + " ausgeteilt – bereit zur Synchronisation.");
      this.broadcast();
    }

    continueAfterMistake() {
      if (this.state.phase !== "MISTAKE_PAUSE") return;
      this._resetAllArms();
      this.state.lastMistake = null;

      if (this.state.lives <= 0) {
        this.state.phase = "GAME_OVER";
        this._emitCue("gameOver");
        this.broadcast();
        return;
      }

      if (this._countRemainingCards() === 0) {
        this._enterLevelClearOrVictory();
      } else {
        this.state.phase = "PLAYING";
        this._setBanner("go", "Weiter geht's!");
        this._emitCue("syncGo");
        this._pushEvent("info", "Runde fortgesetzt.");
      }
      this.broadcast();
    }

    continueAfterShuriken() {
      if (this.state.phase !== "SHURIKEN_RESOLVE") return;
      this._resetAllArms();
      this.state.lastShuriken = null;

      if (this._countRemainingCards() === 0) {
        this._enterLevelClearOrVictory();
      } else {
        this.state.phase = "PLAYING";
        this._setBanner("go", "Weiter geht's!");
        this._emitCue("syncGo");
        this._pushEvent("info", "Runde nach Wurfstern fortgesetzt.");
      }
      this.broadcast();
    }

    returnToLobby() {
      this._clearTimers();
      this.state.phase = "LOBBY";
      this.state.level = 0;
      this.state.pile = [];
      this.state.pendingPlays = [];
      this.state.shurikenVote = null;
      this.state.lastShuriken = null;
      this.state.lastMistake = null;
      this.state.lastReward = null;
      this.state.lastBanner = null;
      this._resetAllArms();
      this._resetAllReady();
      // Getrennte Spieler beim Lobby-Reset entfernen
      this.state.players = this.state.players.filter(function (p) { return p.connected; });
      for (const p of this.state.players) {
        p.hand = [];
      }
      this._pushEvent("info", "Zurück in die Lobby.");
      this.broadcast();
    }

    removeOfflinePlayer(playerId) {
      const idx = this.state.players.findIndex(function (p) { return p.id === playerId && !p.isHost && !p.connected; });
      if (idx === -1) return;
      const removed = this.state.players[idx];
      this.state.players.splice(idx, 1);

      this.state.pendingPlays = this.state.pendingPlays.filter(function (e) { return e.playerId !== playerId; });
      if (this.state.shurikenVote) {
        this.state.shurikenVote.voters = this.state.shurikenVote.voters.filter(function (id) { return id !== playerId; });
      }
      this._pushEvent("warn", "Offline-Spieler " + removed.name + " vom Host entfernt.");

      if (this.state.phase !== "LOBBY" && this.state.players.length < MIN_PLAYERS) {
        this.returnToLobby();
        return;
      }
      if (this.state.phase === "SYNC_READY") {
        this._evaluateSyncHold();
      } else if (this.state.phase === "PLAYING") {
        if (this.state.shurikenVote) this._checkShurikenConsensus();
        if (this.state.pendingPlays.length > 0) {
          this._tryEarlyGraceResolve();
        } else if (this._countRemainingCards() === 0) {
          this._enterLevelClearOrVictory();
        }
      }
      this.broadcast();
    }

    /* Lokale Host-Aktionen */
    setHostReadyHold(held) {
      this._handleReadyHold(this.hostPeerId, { held: held });
    }

    setHostArm(armed) {
      this._handleArmState(this.hostPeerId, { armed: armed });
    }

    playHostCard(card) {
      this._handlePlayCard(this.hostPeerId, { card: card, clientPlayTime: Date.now() });
    }

    proposeHostShuriken() {
      this._handleShurikenPropose(this.hostPeerId);
    }

    voteHostShuriken(approve) {
      this._handleShurikenVote(this.hostPeerId, { approve: approve });
    }

    forceHostResync() {
      this._handleForceResync(this.hostPeerId);
    }

    _handleForceResync(peerId) {
      if (this.state.phase !== "PLAYING") return;
      if (this.state.pendingPlays.length > 0) return;
      const p = this._findPlayer(peerId);
      if (!p || !p.connected) return;

      this._clearTimers();
      this._resetAllArms();
      this._resetAllReady();
      this.state.shurikenVote = null;
      this.state.phase = "SYNC_READY";
      this._setBanner("warn", p.name + " bittet um Fokus – neu konzentrieren!");
      this._emitCue("cancel");
      this._pushEvent("warn", p.name + " hat eine Neu-Konzentration ausgelöst.");
      this.broadcast();
    }

    handleDisconnect(peerId, voluntary) {
      const idx = this.state.players.findIndex(function (p) { return p.id === peerId; });
      if (idx === -1) return;
      const p = this.state.players[idx];

      // In der Lobby direkt entfernen
      if (this.state.phase === "LOBBY") {
        this.state.players.splice(idx, 1);
        this._pushEvent("warn", p.name + " hat den Raum verlassen.");
        this.broadcast();
        return;
      }

      // Im laufenden Spiel: Slot + Handkarten fuer Reconnect erhalten!
      p.connected = false;
      p.disconnectedAt = Date.now();
      p.armed = false;
      p.armedSince = null;
      p.readyHeld = false;

      if (this.state.phase === "SYNC_READY") {
        this._evaluateSyncHold();
      }

      const reasonTag = voluntary ? "hat den Raum verlassen" : "Verbindung unterbrochen – warte auf Reconnect";
      this._pushEvent("warn", p.name + ": " + reasonTag + ".");
      this._setBanner("warn", p.name + " getrennt – warte auf Reconnect …");
      this.broadcast();
    }

    destroy() {
      this._clearTimers();
    }

    _prepareLevel(levelNum) {
      this._clearTimers();
      this.state.phase = "SYNC_READY";
      this.state.pile = [];
      this.state.pendingPlays = [];
      this.state.shurikenVote = null;
      this.state.lastBanner = null;
      this._resetAllArms();
      this._resetAllReady();

      const deck = buildShuffledDeck();
      let cursor = 0;
      for (const p of this.state.players) {
        const hand = deck.slice(cursor, cursor + levelNum);
        cursor += levelNum;
        hand.sort(function (a, b) { return a - b; });
        p.hand = hand;
      }
    }

    _handleJoin(peerId, msg) {
      const token = typeof msg.clientToken === "string" && msg.clientToken.trim() ? msg.clientToken.trim() : null;

      // 1. Pruefen ob Reconnect ueber clientToken oder gleiche peerId
      const existing = this._findPlayerByToken(token) || this._findPlayer(peerId);
      if (existing) {
        const oldId = existing.id;
        existing.id = peerId;
        existing.connected = true;
        existing.disconnectedAt = null;
        if (msg.name) existing.name = sanitizePlayerName(msg.name, existing.name);

        // Referenzen auf alte peerId umhaengen (pendingPlays & shurikenVote)
        if (oldId !== peerId) {
          for (const entry of this.state.pendingPlays) {
            if (entry.playerId === oldId) entry.playerId = peerId;
          }
          if (this.state.shurikenVote) {
            if (this.state.shurikenVote.proposerId === oldId) {
              this.state.shurikenVote.proposerId = peerId;
            }
            this.state.shurikenVote.voters = this.state.shurikenVote.voters.map(function (id) {
              return id === oldId ? peerId : id;
            });
          }
        }

        this._pushEvent("ok", existing.name + " ist wieder verbunden (Reconnect erfolgreich).");
        this._setBanner("go", existing.name + " wieder verbunden!");
        this.sendToClient(peerId, { type: "WELCOME", playerId: peerId, roomCode: this.roomCode, reconnected: true });
        this.broadcast();
        return;
      }

      if (this.state.phase !== "LOBBY") {
        this.sendToClient(peerId, {
          type: "JOIN_REJECTED",
          reason: "In diesem Raum läuft bereits eine Partie."
        });
        return;
      }

      if (this.state.players.length >= MAX_PLAYERS) {
        this.sendToClient(peerId, {
          type: "JOIN_REJECTED",
          reason: "Raum ist bereits voll (max. " + MAX_PLAYERS + " Spieler)."
        });
        this._pushEvent("warn", "Beitritt abgelehnt: Raum voll.");
        return;
      }

      const fallbackName = "Spieler " + (this.state.players.length + 1);
      const name = sanitizePlayerName(msg.name, fallbackName);
      this.state.players.push(this._createPlayer(peerId, name, false, token || peerId));
      this._pushEvent("ok", name + " ist beigetreten.");

      this.sendToClient(peerId, { type: "WELCOME", playerId: peerId, roomCode: this.roomCode, reconnected: false });
      this.broadcast();
    }

    _handleSyncReport(peerId, msg) {
      const p = this._findPlayer(peerId);
      if (!p) return;
      if (typeof msg.rttMs === "number" && Number.isFinite(msg.rttMs)) {
        p.rttMs = Math.round(msg.rttMs * 10) / 10;
      }
      if (typeof msg.offsetMs === "number" && Number.isFinite(msg.offsetMs)) {
        p.offsetMs = Math.round(msg.offsetMs * 10) / 10;
      }
      if (typeof msg.sampleCount === "number") {
        p.sampleCount = msg.sampleCount;
      }
      p.lastSyncAt = typeof msg.lastSyncAt === "number" ? msg.lastSyncAt : Date.now();
      this.broadcast();
    }

    _handleReadyHold(peerId, msg) {
      if (this.state.phase !== "SYNC_READY") return;
      const p = this._findPlayer(peerId);
      if (!p || !p.connected) return;

      const held = Boolean(msg.held);
      if (p.readyHeld === held) return;
      p.readyHeld = held;

      this._evaluateSyncHold();
      this.broadcast();
    }

    _evaluateSyncHold() {
      if (this.state.phase !== "SYNC_READY") return;
      const allReady = this.state.players.length >= MIN_PLAYERS &&
        this.state.players.every(function (p) { return p.connected && p.readyHeld; });

      if (allReady) {
        if (this._syncTimerId === null) {
          this.state.syncHoldStartedAt = Date.now();
          this._pushEvent("info", "Alle Hände aufgelegt – Level startet in 1,0 s …");
          this._syncTimerId = global.setTimeout(() => {
            this._syncTimerId = null;
            if (this.state.phase !== "SYNC_READY") return;
            const stillAll = this.state.players.length >= MIN_PLAYERS &&
              this.state.players.every(function (p) { return p.connected && p.readyHeld; });
            if (!stillAll) {
              this.state.syncHoldStartedAt = null;
              this.broadcast();
              return;
            }
            this.state.syncHoldStartedAt = null;
            this._resetAllReady();
            this._resetAllArms();
            this.state.phase = "PLAYING";
            this._setBanner("go", "Level " + this.state.level + " läuft!");
            this._emitCue("syncGo");
            this._pushEvent("ok", "Level " + this.state.level + " gestartet!");
            this.broadcast();
          }, SYNC_HOLD_DURATION_MS);
        }
      } else if (this._syncTimerId !== null) {
        this._clearSyncTimer();
        this._pushEvent("info", "Synchronisation unterbrochen – jemand hat losgelassen.");
      }
    }

    _handleArmState(peerId, msg) {
      if (this.state.phase !== "PLAYING") return;
      const p = this._findPlayer(peerId);
      if (!p || !p.connected || p.hand.length === 0) return;

      const nextArmed = Boolean(msg.armed);
      if (p.armed === nextArmed) return;

      p.armed = nextArmed;
      p.armedSince = nextArmed ? Date.now() : null;
      this.broadcast();
    }

    /* ------------------------------
     * Wurfstern-Abstimmung (v0.3.0)
     * ------------------------------ */
    _handleShurikenPropose(peerId) {
      if (this.state.phase !== "PLAYING") return;
      if (this.state.stars <= 0) return;
      if (this.state.pendingPlays.length > 0) return;
      if (this._countRemainingCards() === 0) return;
      if (this.state.shurikenVote) return;

      const p = this._findPlayer(peerId);
      if (!p || !p.connected) return;

      this.state.shurikenVote = {
        proposerId: p.id,
        proposerName: p.name,
        voters: [p.id]
      };
      this._resetAllArms();
      this._emitCue("shurikenVote");
      this._pushEvent("info", p.name + " schlägt einen Wurfstern vor (1/" + this.state.players.length + ").");
      this._checkShurikenConsensus();
      this.broadcast();
    }

    _handleShurikenVote(peerId, msg) {
      if (this.state.phase !== "PLAYING" || !this.state.shurikenVote) return;
      const p = this._findPlayer(peerId);
      if (!p || !p.connected) return;

      const approve = Boolean(msg.approve);
      if (!approve) {
        const wasProposer = this.state.shurikenVote.proposerId === p.id;
        this.state.shurikenVote = null;
        const msgText = wasProposer
          ? p.name + " hat den Wurfstern-Vorschlag zurückgezogen."
          : p.name + " lehnt den Wurfstern ab – weiter!";
        this._setBanner("warn", msgText);
        this._pushEvent("info", msgText);
        this.broadcast();
        return;
      }

      if (this.state.shurikenVote.voters.indexOf(p.id) === -1) {
        this.state.shurikenVote.voters.push(p.id);
        this._pushEvent(
          "info",
          p.name + " stimmt dem Wurfstern zu (" + this.state.shurikenVote.voters.length + "/" + this.state.players.length + ")."
        );
      }

      this._checkShurikenConsensus();
      this.broadcast();
    }

    _checkShurikenConsensus() {
      if (!this.state.shurikenVote || this.state.phase !== "PLAYING") return;
      // Alle Spieler muessen verbunden sein und zugestimmt haben
      const allConnected = this.state.players.every(function (p) { return p.connected; });
      if (!allConnected) return;

      const voterSet = new Set(this.state.shurikenVote.voters);
      const unanimous = this.state.players.every(function (p) { return voterSet.has(p.id); });
      if (!unanimous) return;

      // Wurfstern einloesen!
      const proposerName = this.state.shurikenVote.proposerName;
      this.state.shurikenVote = null;
      this._clearGraceTimer();
      this._resetAllArms();

      this.state.stars = Math.max(0, this.state.stars - 1);
      this.state.stats.shurikensUsed += 1;

      const discarded = [];
      for (const p of this.state.players) {
        if (p.hand.length > 0) {
          const lowest = p.hand.shift();
          discarded.push({ playerId: p.id, playerName: p.name, card: lowest });
        }
      }
      discarded.sort(function (a, b) { return a.card - b.card; });

      this.state.lastShuriken = {
        proposerName: proposerName,
        discarded: discarded,
        starsLeft: this.state.stars,
        remainingCards: this._countRemainingCards()
      };
      this.state.phase = "SHURIKEN_RESOLVE";
      this._emitCue("shurikenResolve");

      const discText = discarded.length > 0
        ? discarded.map(function (d) { return d.card + " (" + d.playerName + ")"; }).join(", ")
        : "keine";
      this._pushEvent(
        "ok",
        "WURFSTERN eingesetzt (Vorschlag: " + proposerName + ") – abgelegt: " + discText +
        " | Rest-Wurfsterne: " + this.state.stars + "/" + MAX_STARS + "."
      );
    }

    /* ------------------------------
     * Karte spielen & Grace Period
     * ------------------------------ */
    _handlePlayCard(peerId, msg) {
      if (this.state.phase !== "PLAYING") return;
      const p = this._findPlayer(peerId);
      if (!p || !p.connected || p.hand.length === 0) return;

      const card = Number(msg.card);
      if (!Number.isInteger(card) || p.hand[0] !== card) {
        return;
      }

      // Falls eine Wurfstern-Abstimmung offen war, bricht ein regulärer Zug sie sauber ab
      if (this.state.shurikenVote) {
        this.state.shurikenVote = null;
        this._pushEvent("info", "Wurfstern-Abstimmung abgebrochen (" + p.name + " hat gespielt).");
      }

      const hostNow = Date.now();
      const check = clampClientPlayTime(msg.clientPlayTime, hostNow);
      const deltaMs = Math.round(check.clamped - hostNow);

      p.hand.shift();
      p.armed = false;
      p.armedSince = null;

      const entry = {
        playerId: p.id,
        playerName: p.name,
        card: card,
        playTime: check.clamped,
        deltaMs: deltaMs,
        wasClamped: check.wasClamped,
        receivedAt: hostNow
      };

      const lowestRemaining = this._findLowestRemainingInHands();

      if (this.state.pendingPlays.length === 0 && card < lowestRemaining) {
        this._commitCardsToPile([entry]);
        const clampNote = check.wasClamped ? " [gekappt: " + check.reason + "]" : "";
        this._pushEvent("ok", p.name + " legt " + card + " (0 ms sofort, Δ=" + deltaMs + " ms" + clampNote + ").");
        this._emitCue("play");
        this._afterCardsCommitted();
        this.broadcast();
        return;
      }

      this.state.pendingPlays.push(entry);

      if (!this._tryEarlyGraceResolve()) {
        if (this._graceTimerId === null) {
          const graceMs = this.state.options.gracePeriodMs;
          this._graceTimerId = global.setTimeout(() => {
            this._graceTimerId = null;
            this._resolveGraceTimeout();
          }, graceMs);
        }
        this.broadcast();
      }
    }

    _tryEarlyGraceResolve() {
      if (this.state.phase !== "PLAYING" || this.state.pendingPlays.length === 0) return false;
      const lowestRemaining = this._findLowestRemainingInHands();
      const maxPending = Math.max.apply(null, this.state.pendingPlays.map(function (e) { return e.card; }));

      if (maxPending < lowestRemaining) {
        this._clearGraceTimer();
        const sorted = this.state.pendingPlays.slice().sort(function (a, b) { return a.card - b.card; });
        this.state.pendingPlays = [];

        this._commitCardsToPile(sorted);
        if (sorted.length > 1) {
          this.state.stats.graceSaves += 1;
          const seqText = sorted.map(function (e) { return e.card + " (" + e.playerName + ")"; }).join(" → ");
          this._setBanner("grace", "Grace-Save! " + seqText + " rechtzeitig sortiert.");
          this._emitCue("graceSave");
          this._pushEvent("ok", "Grace-Period gerettet: " + seqText + ".");
        } else {
          const single = sorted[0];
          this._emitCue("play");
          this._pushEvent("ok", single.playerName + " legt " + single.card + " (aufgelöst).");
        }
        this._afterCardsCommitted();
        this.broadcast();
        return true;
      }
      return false;
    }

    _resolveGraceTimeout() {
      if (this.state.phase !== "PLAYING" || this.state.pendingPlays.length === 0) return;

      const sorted = this.state.pendingPlays.slice().sort(function (a, b) { return a.card - b.card; });
      this.state.pendingPlays = [];

      const maxPlayed = sorted[sorted.length - 1];
      const lowestRemaining = this._findLowestRemainingInHands();

      if (maxPlayed.card < lowestRemaining) {
        this._commitCardsToPile(sorted);
        if (sorted.length > 1) {
          this.state.stats.graceSaves += 1;
          this._setBanner("grace", "Grace-Save! Karten rechtzeitig sortiert.");
          this._emitCue("graceSave");
        } else {
          this._emitCue("play");
        }
        this._afterCardsCommitted();
        this.broadcast();
        return;
      }

      const prevPileTop = this.state.pile.length > 0 ? this.state.pile[this.state.pile.length - 1].card : "–";

      const discarded = [];
      for (const p of this.state.players) {
        const keep = [];
        for (const c of p.hand) {
          if (c < maxPlayed.card) {
            discarded.push({ playerId: p.id, playerName: p.name, card: c });
          } else {
            keep.push(c);
          }
        }
        p.hand = keep;
      }
      discarded.sort(function (a, b) { return a.card - b.card; });

      this._commitCardsToPile(sorted);

      this.state.lives = Math.max(0, this.state.lives - 1);
      this.state.stats.mistakes += 1;

      const alsoSortedEntries = sorted.length > 1
        ? sorted.map(function (e) { return e.card + " (" + e.playerName + ")"; })
        : null;

      this.state.lastMistake = {
        playedCard: maxPlayed.card,
        playedByName: maxPlayed.playerName,
        alsoSorted: alsoSortedEntries,
        prevPileTop: prevPileTop,
        discarded: discarded,
        livesLeft: this.state.lives
      };

      const discText = discarded.map(function (d) { return d.card + " (" + d.playerName + ")"; }).join(", ");
      const nextLowest = this._findLowestRemainingInHands();
      const nextLowStr = Number.isFinite(nextLowest) ? String(nextLowest) : "keine";
      const alsoStr = alsoSortedEntries ? " | Puffer-Karten: [" + alsoSortedEntries.join(" → ") + "]" : "";

      this._pushEvent(
        "err",
        "FEHLER (Lvl " + this.state.level + "): " + maxPlayed.playerName + " spielte " + maxPlayed.card +
        " (Stapel davor: " + prevPileTop + alsoStr + ") – übersprungen & abgeworfen: " + discText +
        " | danach tiefste Handkarte: " + nextLowStr + " | -1 Leben (Rest: " + this.state.lives + "/" + MAX_LIVES + ")."
      );

      if (this.state.lives <= 0) {
        this.state.phase = "GAME_OVER";
        this._emitCue("gameOver");
        this._pushEvent("err", "GAME OVER in Level " + this.state.level + "!");
      } else {
        this.state.phase = "MISTAKE_PAUSE";
        this._emitCue("mistake");
      }

      this.broadcast();
    }

    _commitCardsToPile(sortedEntries) {
      for (const entry of sortedEntries) {
        this.state.pile.push({
          card: entry.card,
          playerName: entry.playerName,
          deltaMs: entry.deltaMs,
          wasClamped: entry.wasClamped
        });
      }
      this.state.pileVersion += 1;
      this._resetAllArms();
    }

    _afterCardsCommitted() {
      if (this._countRemainingCards() === 0) {
        this._enterLevelClearOrVictory();
      }
    }

    _enterLevelClearOrVictory() {
      this._clearTimers();
      this._resetAllArms();
      this.state.shurikenVote = null;

      if (this.state.level >= this.state.targetLevel) {
        this.state.phase = "VICTORY";
        this.state.lastReward = null;
        this._emitCue("victory");
        this._pushEvent("ok", "SIEG! Alle " + this.state.targetLevel + " Level geschafft!");
        return;
      }

      let rewardText = "Keine Belohnung nach diesem Level.";
      let rewardType = "none";

      if (STAR_REWARD_LEVELS.has(this.state.level)) {
        if (this.state.stars < MAX_STARS) {
          this.state.stars += 1;
          rewardText = "+1 Wurfstern (jetzt " + this.state.stars + "/" + MAX_STARS + ")";
          rewardType = "star";
        } else {
          rewardText = "Wurfstern-Maximum bereits erreicht (" + MAX_STARS + "/" + MAX_STARS + ")";
          rewardType = "star_cap";
        }
      } else if (LIFE_REWARD_LEVELS.has(this.state.level)) {
        if (this.state.lives < MAX_LIVES) {
          this.state.lives += 1;
          rewardText = "+1 Leben (jetzt " + this.state.lives + "/" + MAX_LIVES + ")";
          rewardType = "life";
        } else {
          rewardText = "Lebens-Maximum bereits erreicht (" + MAX_LIVES + "/" + MAX_LIVES + ")";
          rewardType = "life_cap";
        }
      }

      this.state.lastReward = {
        completedLevel: this.state.level,
        type: rewardType,
        text: rewardText
      };
      this.state.phase = "LEVEL_CLEAR";
      this._emitCue("levelClear");
      this._pushEvent("ok", "Level " + this.state.level + " geschafft! " + rewardText);
    }
  }

  global.TMNHost = {
    MIN_PLAYERS: MIN_PLAYERS,
    MAX_PLAYERS: MAX_PLAYERS,
    MAX_LIVES: MAX_LIVES,
    MAX_STARS: MAX_STARS,
    PLAYTIME_MAX_BACK_MS: PLAYTIME_MAX_BACK_MS,
    DEFAULT_GRACE_MS: DEFAULT_GRACE_MS,
    SYNC_HOLD_DURATION_MS: SYNC_HOLD_DURATION_MS,
    GAME_CONFIGS: GAME_CONFIGS,
    clampClientPlayTime: clampClientPlayTime,
    MindHost: MindHost
  };
})(window);
