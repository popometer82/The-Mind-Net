# The Mind Net – v0.3.0 (Komplett & Mobil-Politur)

Browserbasierte Umsetzung von *The Mind* ohne eigenen Spielserver (HTML / CSS / Vanilla JS, Mobile-First, Host-Browser + WebRTC via PeerJS 1.5.5).

## Neu in v0.3.0
- **Wurfstern-Abstimmungsprozess (`SHURIKEN_RESOLVE`):** Jeder Spieler kann im Spiel einen Wurfstern vorschlagen; alle anderen können zustimmen oder ablehnen (Vorschlagender kann zurückziehen). Bei Einstimmigkeit verbraucht das Team 1 Wurfstern, jeder legt seine niedrigste Karte offen ab (separat vom Ablagestapel, nach Originalregeln). Werden dabei die letzten Karten des Levels entfernt, gilt das Level direkt als geschafft.
- **Dezente Audio-Signale (Web Audio API):** 100 % offlinefähige, sanfte Synth-Signale (keine externen Audiodateien) für Finger-Auflegen, Abbruch, Karte legen, Grace-Save, Sync-Start, Wurfstern, Fehler, Level-Clear, Sieg & Game Over – jederzeit per **Ton: An/Aus** umschaltbar.
- **Haptisches Feedback (Vibration API):** Feine Vibrationsmuster auf unterstützten Mobilgeräten (Android) inkl. **Vib: An/Aus**-Schalter.
- **Automatischer Screen Wake Lock:** Aktiviert sich beim Raumeintritt automatisch (unter HTTPS / `localhost`) und fordert den Lock nach Tab-Wechsel selbstständig wieder an.
- **Visuelle Reconnect-Hinweise & Session-Erhalt:**
  - Verliert ein Client mitten im Spiel die Verbindung, behält der Host dessen Slot und Handkarten (`GETRENNT`-Badge + gelber Hinweis-Banner).
  - Der Client startet automatisch bis zu 5 Reconnect-Versuche (mit `clientToken` je Tab) und kehrt nahtlos mit seinen genauen Karten zurück.
  - Für schnelle Multi-Tab-Tests gibt es im Client-Diagnose-Panel den Button **Test: Abbruch**.
- **UX- & Debug-Verbesserungen aus v0.2.0:**
  - Sichtbares **SLOW-MO 2,5 s**- und **PC-SYNC**-Badge oben im Raum und am Ablagestapel.
  - Deutliches **Abbruch-Feedback** (roter Flash im Pad + Banner + Doppel-Ton/-Vibration), wenn der Zeiger außerhalb losgelassen oder der Stapel-Wechsel-Schutz ausgelöst wird.
  - Ausführlicheres **Fehler-Log** mit vorherigem Stapel-Top, eventuellen weiteren Grace-Puffer-Karten (`alsoSorted`) und der danach tiefsten Handkarte.

## Lokal testen (Windows 11)
1. **Rollback-Sicherung:** Aktuellen `v0.2.0`-Stand in GitHub Desktop committen.
2. Inhalt aus `the-mind-net/` in `C:\Coding Projekte\the-mind-net` entpacken und bestehende Dateien ersetzen.
3. `start-local.bat` doppelklicken oder per PowerShell starten:
   ```powershell
   cd "C:\Coding Projekte\the-mind-net"; python dev-server.py 8000
   ```

## Prüfpunkte für v0.3.0
- [ ] **Wurfstern – Ablehnen:** Spieler A klickt *Wurfstern vorschlagen* → Spieler B klickt *Ablehnen* → Abstimmung schließt, 0 Wurfsterne verbraucht, Spiel läuft weiter.
- [ ] **Wurfstern – Einstimmig (`SHURIKEN_RESOLVE`):** Spieler A schlägt vor, Spieler B stimmt zu → `★` sinkt um 1, `SHURIKEN_RESOLVE` zeigt die niedrigsten Karten aller Spieler, *Weiter* setzt das Level fort (oder schließt es bei 0 Restkarten direkt ab).
- [ ] **Audio & Haptik:** Beim Spielen, Abbrechen, Wurfstern und Fehler sind dezente Töne hörbar und über **Ton: Aus** sofort stumm; auf Android-Handy vibriert es spürbar.
- [ ] **Abbruch-Feedback:** Im Spiel gedrückt halten, Zeiger aus dem Pad ziehen und loslassen → rotes Pad (`ABGEBROCHEN – X bleibt auf der Hand`) + kurzes Banner + absteigender Doppel-Ton.
- [ ] **Slow-Mo-Badge:** In der Lobby 2500 ms wählen → im Spiel sind die gelben Badges `SLOW-MO 2,5 s` sichtbar.
- [ ] **Reconnect-Test:** Mitten im laufenden Level im **Client-Tab** das Diagnose-Panel aufklappen → **Test: Abbruch** klicken → roter Reconnect-Banner im Client + gelber Offline-Hinweis im Host → nach ~1,5 s verbindet sich der Client automatisch neu und hat exakt seine vorherigen Handkarten zurück.
- [ ] **Screen Wake Lock:** Im Raum unter `127.0.0.1` oder GitHub Pages (HTTPS) steht der Button automatisch auf **Wake: An**.
- [ ] **Fehler-Log:** Bei provoziertem Fehler zeigt das Log `Stapel davor`, abgeworfene Karten und `danach tiefste Handkarte`.

## Nächster Meilenstein
- **v0.4.0 (Offline-Modus – WLAN & Hotspot ohne Internet):** PWA-Manifest + Service Worker sowie manueller lokaler WebRTC-QR-Code-Handshake (Offer/Answer) ohne PeerJS-Signaling-Server.
