"use strict";
/**
 * Test de fumée Electron : vrai main.js + vrais preloads + vrai renderer, faux Ollama local.
 * Le parcours « Installer Ollama / Télécharger le modèle IA » est piloté par de vrais clics dans le volet Assistant IA.
 * À lancer sur une machine SANS Ollama (la phase A suppose « Ollama absent ») :
 *     npm run test:smoke
 * (Linux sans écran : xvfb-run -a npx electron --no-sandbox smoke-electron.js)
 *
 * Limites : l'installation réelle d'Ollama (installateur Windows de 2 Go) n'est pas exécutée ici ; elle est couverte
 * par les tests unitaires avec un faux installateur et un faux PowerShell.
 */
const net = require("net");
const { app, dialog, BrowserWindow } = require("electron");
const { createMockOllama } = require("./tests/helpers.js");

const out = [];
const log = (name, ok, info = "") => { out.push({ name, ok }); console.log(`SMOKE ${ok ? "PASS" : "FAIL"} - ${name}${info ? " :: " + info : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await sleep(40); } return null; };

(async () => {
    const port = await new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
    process.env.OLLAMA_HOST = `0.0.0.0:${port}`; // Hare doit suivre OLLAMA_HOST
    console.log(`SMOKE ENV electron=${process.versions.electron} chrome=${process.versions.chrome} node=${process.versions.node} platform=${process.platform}/${process.arch}`);

    // Toute boîte de dialogue système est enregistrée : le parcours Ollama ne doit en ouvrir AUCUNE.
    const dialogCalls = [];
    dialog.showMessageBox = async (...args) => { dialogCalls.push(args.find((a) => a && a.title)?.title || "?"); return { response: 0 }; };
    dialog.showMessageBoxSync = (...args) => { dialogCalls.push("sync:" + (args.find((a) => a && a.title)?.title || "?")); return 0; };
    require("./main.js");
    await app.whenReady();

    const mainWin = await until(() => BrowserWindow.getAllWindows().find((w) => /index\.html/.test(w.webContents.getURL())));
    if (!mainWin) { log("fenêtre principale chargée", false); return app.exit(1); }
    log("fenêtre principale chargée (preloads + i18n + module)", true);
    await sleep(2500);

    const rjs = (code) => mainWin.webContents.executeJavaScript(code);
    const ui = () => rjs(`(() => {
        const q = (id) => document.getElementById(id); const shown = (el) => !el.hidden && getComputedStyle(el).display !== "none";
        const rect = (el) => { const r = el.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), inView: r.width > 0 && r.height > 0 && r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight }; };
        const cons = q("ai-ollama-consent"), prog = q("ai-ollama-progress"), btn = q("ai-ollama-action");
        const topEl = shown(cons) ? document.elementFromPoint(cons.getBoundingClientRect().left + 20, cons.getBoundingClientRect().top + 10) : null;
        return {
            state: q("ai-ollama-status").dataset.state, text: q("ai-ollama-status-text").textContent,
            btnVisible: shown(btn), btnText: btn.textContent,
            consentVisible: shown(cons), consentTitle: q("ai-ollama-consent-title").textContent, consentText: q("ai-ollama-consent-text").textContent,
            consentOk: q("ai-ollama-consent-ok").textContent, consentRect: shown(cons) ? rect(cons) : null, consentOnTop: topEl ? cons.contains(topEl) : null,
            progressVisible: shown(prog), progressLabel: q("ai-ollama-progress-label").textContent, progressStats: q("ai-ollama-progress-stats").textContent,
            barWidth: parseFloat(q("ai-ollama-progress-bar").style.width) || 0, indeterminate: q("ai-ollama-progress-track").classList.contains("indeterminate"),
            cancelVisible: shown(q("ai-ollama-progress-cancel")), cancelText: q("ai-ollama-progress-cancel").textContent
        }; })()`);
    const click = (id) => rjs(`document.getElementById("${id}").click()`);
    const idle = () => until(async () => { const u = await ui(); return !u.progressVisible; }, 25000);

    // A. Ollama absent
    let u = await ui();
    log("A. sans Ollama : bouton « Installer Ollama » visible, texte explicite, ni confirmation ni progression",
        u.state === "not-installed" && u.btnVisible && /Install Ollama|Installer Ollama/.test(u.btnText) && /not installed|pas installé/i.test(u.text) && !u.consentVisible && !u.progressVisible, JSON.stringify(u));
    const st0 = await rjs(`window.api.nanobrowser.getOllamaStatus()`);
    log("A'. Hare interroge l'adresse d'OLLAMA_HOST", st0.endpoint === `http://127.0.0.1:${port}`, st0.endpoint);

    // Ouverture du volet Assistant IA (fermé par défaut) : c'est là que l'utilisateur voit et clique.
    await rjs(`window.api.toggleAiSidebar(true)`);
    await sleep(1500);
    const sb = await rjs(`(() => { const r = document.getElementById("ai-ollama-status").getBoundingClientRect(); return { w: Math.round(r.width), inView: r.width > 0 && r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight }; })()`);
    log("A2. le volet Assistant IA s'ouvre et son contenu est dans la zone visible de la fenêtre", sb.inView === true, JSON.stringify(sb));
    u = await ui();
    log("A3. ouvrir le volet n'installe rien et n'ouvre aucune boîte : Ollama absent, bouton « Installer Ollama »", u.state === "not-installed" && u.btnVisible && dialogCalls.length === 0, JSON.stringify({ s: u.state }));

    // B. confirmation intégrée au volet (installation) : visible, lisible, annulable, sans boîte système
    await click("ai-ollama-action");
    u = await ui();
    log("B. « Installer Ollama » : confirmation affichée DANS le volet (taille, source officielle, signature, sans droits admin)",
        u.consentVisible && !u.btnVisible && /Install Ollama|Installer Ollama/.test(u.consentTitle) && /2 GB|2 Go/.test(u.consentText) && /signature/i.test(u.consentText) && /administrator|administrateur/i.test(u.consentText), JSON.stringify({ t: u.consentTitle, x: u.consentText.slice(0, 80) }));
    log("B'. la confirmation est réellement visible (dans la fenêtre, non recouverte) et aucune boîte système n'est ouverte",
        u.consentRect && u.consentRect.inView && u.consentOnTop === true && dialogCalls.length === 0, JSON.stringify({ rect: u.consentRect, onTop: u.consentOnTop, dialogs: dialogCalls.length }));
    await click("ai-ollama-consent-cancel");
    u = await ui();
    log("B''. Annuler : retour au bouton, rien n'a été installé", !u.consentVisible && u.btnVisible && u.state === "not-installed" && !u.progressVisible);

    // C. Ollama démarré, modèle absent
    const mock = createMockOllama({ models: [] });
    await mock.listen(port);
    await rjs(`window.api.nanobrowser.getOllamaStatus()`);
    await sleep(300);
    u = await ui();
    log("C. modèle absent : message explicite avec taille + bouton « Télécharger le modèle IA »",
        u.state === "model-missing" && u.btnVisible && /Download the AI model|Télécharger le modèle IA/.test(u.btnText) && /not installed yet|pas encore installé/i.test(u.text) && /1 GB|1 Go/.test(u.text), JSON.stringify({ s: u.state, b: u.btnText, t: u.text.slice(0, 70) }));
    await click("ai-ollama-action");
    u = await ui();
    log("C'. confirmation du téléchargement dans le volet : modèle, taille ≈ 1 Go, reprise possible ; visible ; aucune boîte système",
        u.consentVisible && /qwen2\.5:1\.5b/.test(u.consentText) && /1 GB|1 Go/.test(u.consentText) && /resum|reprendra/i.test(u.consentText) && u.consentRect.inView && u.consentOnTop === true && dialogCalls.length === 0, JSON.stringify({ x: u.consentText.slice(0, 90), dialogs: dialogCalls.length }));
    await click("ai-ollama-consent-cancel");
    log("C''. Annuler la confirmation : aucun téléchargement lancé", mock.state.pullCalls === 0 && (await ui()).btnVisible);

    // D. L'interface d'Ollama est ouverte devant Hare + coupure réseau pendant le téléchargement : reprise automatique, puis prêt
    const fakeOllama = new BrowserWindow({ width: 640, height: 420, title: "Ollama", show: true });
    await fakeOllama.loadURL("data:text/html,<h1>Ollama (fenetre simulee)</h1>");
    fakeOllama.focus();
    mock.state.pullMode = "drop-first"; mock.state.stepDelay = 120; mock.state.pullCalls = 0;
    await click("ai-ollama-action"); await click("ai-ollama-consent-ok");
    let sawProgress = null, sawStatsPct = false, sawCancel = false;
    await until(async () => {
        const x = await ui();
        if (x.progressVisible && x.barWidth > 0 && !x.indeterminate) { sawProgress = sawProgress || x; }
        if (x.progressVisible && /\d+(\.\d+)?\s?%\s—\s.+\/.+/.test(x.progressStats)) sawStatsPct = true;
        if (x.progressVisible && x.cancelVisible) sawCancel = true;
        return x.state === "ready";
    }, 30000);
    u = await ui();
    log("D. progression réelle visible dans le volet : pourcentage, volume téléchargé / total, état, bouton « Annuler »",
        !!sawProgress && sawStatsPct && sawCancel && /Downloading model|Téléchargement du modèle/.test(sawProgress?.progressLabel || ""), JSON.stringify({ label: sawProgress?.progressLabel, stats: sawProgress?.progressStats }));
    log("D'. coupure réseau en cours de route : reprise automatique (2 appels), modèle vérifié et chargé", mock.state.pullCalls === 2 && mock.state.models.length === 1 && mock.state.loaded.length === 1, `appels=${mock.state.pullCalls}`);
    log("D''. passage automatique à « Assistant IA prêt » (plus de bouton, plus de progression)",
        u.state === "ready" && /AI assistant ready|Assistant IA prêt/.test(u.text) && !u.btnVisible && !u.progressVisible && !u.consentVisible, JSON.stringify({ s: u.state, t: u.text }));
    log("D'''. avec l'interface d'Ollama ouverte devant : parcours complet sans aucune boîte système", dialogCalls.length === 0 && !fakeOllama.isDestroyed(), `dialogs=${dialogCalls.length}`);
    fakeOllama.destroy();

    // E. annulation du téléchargement depuis le volet
    mock.state.models = []; mock.state.loaded = []; mock.state.pullMode = "ok"; mock.state.stepDelay = 250; mock.state.pullCalls = 0;
    await rjs(`window.api.nanobrowser.getOllamaStatus()`); await sleep(200);
    await click("ai-ollama-action"); await click("ai-ollama-consent-ok");
    await until(async () => { const x = await ui(); return x.progressVisible && x.barWidth > 0; }, 8000);
    await click("ai-ollama-progress-cancel");
    u = await ui();
    log("E. clic sur « Annuler » : le libellé passe à « Annulation… » (pas de double clic)", /Cancelling|Annulation/.test(u.cancelText) || !u.progressVisible, u.cancelText);
    await idle(); await sleep(300);
    u = await ui();
    log("E'. après l'annulation : retour à « modèle absent » avec le bouton, rien de bloqué", u.state === "model-missing" && u.btnVisible && !u.progressVisible && mock.state.pullCalls === 1, JSON.stringify({ s: u.state, calls: mock.state.pullCalls }));

    // F. question posée alors que le modèle manque : message guidé, aucune boîte
    const rF = await rjs(`window.api.nanobrowser.askOllama({ prompt: "résume cette page", model: "qwen2.5:1.5b" })`);
    u = await ui();
    log("F. question sans modèle : message guidé vers le bouton du volet, aucune boîte système, bouton toujours affiché",
        /Download the AI model|Télécharger le modèle IA/.test(String(rF)) && dialogCalls.length === 0 && u.btnVisible, String(rF).slice(0, 110));

    // G. échec (mémoire insuffisante) -> message clair + « Réessayer » -> succès
    mock.state.stepDelay = 5; mock.state.models = ["qwen2.5:1.5b"]; mock.state.loaded = []; mock.state.generateMode = "oom";
    await rjs(`window.api.nanobrowser.setupOllama({ consent: {} })`);
    u = await ui();
    log("G. mémoire insuffisante : message compréhensible + bouton « Réessayer »", u.state === "setup-failed" && /memory|mémoire/i.test(u.text) && u.btnVisible && /Retry|Réessayer/.test(u.btnText), JSON.stringify({ s: u.state, b: u.btnText }));
    mock.state.generateMode = "ok";
    await click("ai-ollama-action");
    await until(async () => (await ui()).state === "ready", 15000);
    u = await ui();
    log("G'. clic sur « Réessayer » : l'assistant devient prêt", u.state === "ready" && !u.btnVisible, u.state);

    // I. modèle déjà téléchargé : chargé automatiquement à l'ouverture du volet, sans aucun clic
    mock.state.loaded = [];
    await rjs(`window.api.toggleAiSidebar(false)`); await sleep(400);
    await rjs(`window.api.toggleAiSidebar(true)`);
    await until(async () => (await ui()).state === "ready", 15000);
    u = await ui();
    log("I. modèle déjà installé : chargé automatiquement à l'ouverture du volet → « Assistant IA prêt », sans consentement ni boîte",
        u.state === "ready" && mock.state.loaded.length === 1 && dialogCalls.length === 0, JSON.stringify({ s: u.state, loaded: mock.state.loaded }));

    // J. langue (événement réel du processus principal)
    await rjs(`renderOllamaStatus({ state: "not-installed", endpoint: "x", model: "m" });`);
    mainWin.webContents.send("language-changed", "fr");
    await sleep(500);
    u = await ui();
    log("J. changement de langue : bouton et texte suivent (fr)", /Installer Ollama/.test(u.btnText) && /installé/.test(u.text), JSON.stringify({ b: u.btnText }));

    log("K. bilan : aucune boîte de dialogue système n'a été ouverte pendant tout le parcours Ollama", dialogCalls.length === 0, `dialogs=${JSON.stringify(dialogCalls)}`);

    await mock.close();
    const failed = out.filter((o) => !o.ok).length;
    console.log(`SMOKE RESULT ${out.length - failed}/${out.length}`);
    app.exit(failed ? 1 : 0);
})().catch((e) => { console.log("SMOKE CRASH", e && e.stack); app.exit(2); });
setTimeout(() => { console.log("SMOKE TIMEOUT"); app.exit(3); }, 170000);
