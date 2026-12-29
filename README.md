# The Mind Net – v0.2.0 (Spielbarer Kern)

Browserbasierte Umsetzung von *The Mind* ohne eigenen Spielserver (HTML / CSS / Vanilla JS, Mobile-First, Host-Browser + WebRTC via PeerJS 1.5.5).

## Neu in v0.2.0
- **Vollständiger Zustandsautomat:** `LOBBY` → `SYNC_READY` → `PLAYING` → `MISTAKE_PAUSE` / `LEVEL_CLEAR` → `VICTORY` / `GAME_OVER`
- **Originalregeln nach Spieleranzahl:**
  - 2 Spieler: Ziel Level 12 · 2 Leben · 1 Wurfstern
  - 3 Spieler: Ziel Level 10 · 3 Leben · 1 Wurfstern
  - 4 Spieler: Ziel Level 8 · 4 Leben · 1 Wurfstern
- **Belohnungen nach Level-Abschluss:** Level 2, 5, 8 → +1 Wurfstern (max. 3) · Level 3, 6, 9 → +1 Leben (max. 5). *(Wurfstern-Abstimmung folgt in v0.3.0.)*
- **Synchronisations-Ritual (`SYNC_READY`):** Alle Spieler halten 1,0 s gleichzeitig gedrückt (mit laufendem Fortschrittsbalken). Für Tests an einem einzelnen PC gibt es im Host-Bereich die Option **Sync-Ritual per Klick einrasten**.
- **300-ms-Grace-Period (ohne Info-Leak):** Tiefste Karte geht sofort durch (0 ms). Liegt noch eine niedrigere Handkarte im Umlauf, puffert der Host (auch `cardCount` der Mitspieler bleibt währenddessen stabil), sortiert rechtzeitig eintreffende Karten aufsteigend (`Grace-Save`) oder zieht erst nach Ablauf 1 Leben ab und deckt übersprungene Karten auf.
- **Hold-to-Arm inkl. Stapel-Wechsel-Schutz:** Landet während des Haltens eine fremde Karte auf dem Stapel, wird der laufende Tastendruck sicher abgebrochen, sodass man nicht versehentlich die nächste Karte mit-ausspielt.
- **Multi-Tab-Test-Hilfen (Host, optional):** Umschalter auf **2500 ms Grace Period (Slow-Mo)** zum bequemen Prüfen der Überholungs-Sortierung auf einem einzelnen PC.
- **Kompaktes Spiel-UI:** Diagnose, Live-Ping, Clock-Sync, Mock-Lag-Slider und Ereignis-Log sitzen in einem einklappbaren Panel unter dem Spielfeld.

## Lokal testen (Windows 11)
1. **Vor dem Überschreiben:** Aktuellen Stand in GitHub Desktop committen (Rollback-Sicherung).
2. ZIP in deinen Projektordner entpacken (bestehende Dateien `index.html`, `style.css`, `js/*`, `README.md`, `start-local.bat`, `dev-server.py` ersetzen).
3. `start-local.bat` doppelklicken oder in PowerShell starten:
   ```powershell
   python dev-server.py 8000
   ```
4. **Tab 1 (Host):** Raum erstellen → unter **Multi-Tab-Test-Hilfen** optional *Sync-Ritual per Klick einrasten* aktivieren und für den Grace-Test *2500 ms (Slow-Mo)* wählen.
5. **Tab 2 (Client):** Link öffnen → beitreten.
6. Host klickt **Spiel starten**.

## Prüfpunkte für v0.2.0
- [ ] Spielstart erst ab 2 Spielern möglich; Startwerte passen (z. B. 2 Spieler: `1 / 12`, `♥ 2 / 5`, `★ 1 / 3`).
- [ ] Datenschutz: Jeder Tab sieht ausschließlich seine eigenen sortierten Handkarten.
- [ ] `SYNC_READY`: Erst wenn alle Hände drauf liegen (oder eingerastet sind), füllt sich der 1,0-s-Balken und Level 1 startet.
- [ ] Niedrigste Karte legen: sofort auf dem Ablagestapel (0 ms).
- [ ] Hold-to-Arm: Halten zeigt `FINGER DRAUF` im anderen Tab; Wegziehen bricht sauber ab.
- [ ] **Grace-Save-Test** (mit 2500 ms Slow-Mo in 2 Tabs): Tab mit **höherer** Karte spielt zuerst → bleibt unsichtbar im Puffer („wird geprüft …“) → innerhalb von 2,5 s spielt der andere Tab die **niedrigere** Karte → beide landen sortiert auf dem Stapel + grünes **Grace-Save**-Banner + **0 Leben verloren**!
- [ ] **Fehler-Test:** Tab mit **höherer** Karte spielt und der andere wartet das Fenster ab → `MISTAKE_PAUSE` zeigt gespielte + aufgedeckte niedrigere Karte, zieht genau **1 Leben** ab → `Weiter` setzt fort (oder `GAME_OVER` bei 0 Leben).
- [ ] **Level-Abschluss & Belohnung:** Nach Level 2 erscheint `+1 Wurfstern` (`2 / 3`), nach Level 3 `+1 Leben`.

## Nächster Meilenstein
- **v0.3.0 (Komplett & Mobil-Politur):** Wurfstern-Abstimmungsprozess (`SHURIKEN_RESOLVE`), haptisches Feedback (Vibration), dezente Audio-Signale, automatischer Wake Lock & Reconnect-Hinweise.
