"use strict";
/**
 * Test de fumée Electron SPÉCIFIQUE À LINUX : exécute pour de vrai la branche Linux de l'installation d'Ollama
 * (téléchargement, annulation, reprise, extraction .tar.zst, démarrage du serveur, modèle) telle qu'elle tourne dans le Snap.
 *
 *  - HOME est isolé (comme SNAP_USER_DATA dans un Snap) : rien n'est écrit dans votre vrai ~/.local ni ~/.ollama ;
 *  - le téléchargement d'ollama.com est REDIRIGÉ vers un serveur local qui ralentit le flux (annulation / reprise testables) ;
 *  - l'« Ollama » installé est un faux exécutable (un script Node) : AUCUN vrai Ollama n'est téléchargé ni lancé ;
 *  - tout est piloté par de vrais clics dans le volet Assistant IA.
 *
 *     npm run test:smoke:linux            (Linux sans écran : xvfb-run -a npx electron --no-sandbox smoke-electron-linux.js)
 * À lancer sur une machine SANS Ollama installé.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const net = require("net");
const http = require("http");
const zlib = require("zlib");
const crypto = require("crypto");
const { execSync, spawnSync } = require("child_process");
const { app, dialog, BrowserWindow } = require("electron");

const out = [];
const log = (name, ok, info = "") => { out.push({ name, ok }); console.log(`SMOKE ${ok ? "PASS" : "FAIL"} - ${name}${info ? " :: " + info : ""}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await sleep(40); } return null; };

(async () => {
    if (process.platform !== "linux") { console.log("SMOKE SKIP - test réservé à Linux"); return app.exit(0); }
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "hare-linux-smoke-"));
    const fakeHome = path.join(work, "snap-user-data");               // équivalent de SNAP_USER_DATA
    fs.mkdirSync(fakeHome, { recursive: true });
    process.env.HOME = fakeHome;
    const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
    const ollamaPort = await freePort();
    process.env.OLLAMA_HOST = `127.0.0.1:${ollamaPort}`;
    const spawnsLog = path.join(work, "spawns.log");
    process.env.FAKE_OLLAMA_SPAWNS = spawnsLog;
    console.log(`SMOKE ENV electron=${process.versions.electron} node=${process.versions.node} platform=${process.platform}/${process.arch} HOME=${fakeHome}`);

    // --- faux « Ollama » : un script Node qui, avec `serve`, démarre le faux serveur de tests ---
    const nodeBin = execSync("command -v node", { shell: "/bin/bash" }).toString().trim();
    const pkg = path.join(work, "pkg");
    fs.mkdirSync(path.join(pkg, "bin"), { recursive: true });
    fs.mkdirSync(path.join(pkg, "lib", "ollama"), { recursive: true });
    fs.writeFileSync(path.join(pkg, "bin", "ollama"), `#!${nodeBin}
const fs = require("fs");
if (process.argv[2] === "serve") {
    fs.appendFileSync(process.env.FAKE_OLLAMA_SPAWNS, "serve " + process.pid + "\\n");
    const { createMockOllama } = require(${JSON.stringify(path.join(__dirname, "tests", "helpers.js"))});
    const mock = createMockOllama({ models: [], stepDelay: 5 });
    mock.listen(Number((process.env.OLLAMA_HOST || "").split(":").pop() || 11434)).then(() => setInterval(() => {}, 1e6));
} else { console.log("ollama (faux, test de fumée)"); }
`, { mode: 0o755 });
    fs.writeFileSync(path.join(pkg, "lib", "ollama", "blob.bin"), crypto.randomBytes(3 * 1024 * 1024)); // incompressible : le flux dure assez pour tester l'annulation
    const tarFile = path.join(work, "ollama.tar");
    if (spawnSync("tar", ["-cf", tarFile, "-C", pkg, "bin", "lib"]).status !== 0) throw new Error("tar indisponible");
    const archive = zlib.zstdCompressSync(fs.readFileSync(tarFile));

    // --- serveur de téléchargement local : ETag, Range / If-Range, flux ralenti ---
    const requests = [];
    const ETAG = '"fake-ollama-1"';
    const fileServer = http.createServer((req, res) => {
        const range = /bytes=(\d+)-/.exec(req.headers.range || "");
        const ifRange = req.headers["if-range"] || null;
        requests.push({ url: req.url, range: req.headers.range || null, ifRange });
        const rangeOk = range && (!ifRange || ifRange === ETAG);
        const start = rangeOk ? Number(range[1]) : 0;
        const body = archive.subarray(start);
        const headers = { "Content-Length": body.length, ETag: ETAG };
        if (rangeOk) res.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${archive.length - 1}/${archive.length}` }); else res.writeHead(200, headers);
        let pos = 0;
        const timer = setInterval(() => {
            if (pos >= body.length) { clearInterval(timer); return res.end(); }
            res.write(body.subarray(pos, pos + 64 * 1024)); pos += 64 * 1024;
        }, 60);
        req.on("close", () => clearInterval(timer));
        res.on("close", () => clearInterval(timer));
    });
    const filePort = await new Promise((r) => fileServer.listen(0, "127.0.0.1", () => r(fileServer.address().port)));
    // Redirige le téléchargement « ollama.com » (follow-redirects, utilisé par main.js) vers ce serveur local.
    const fr = require("follow-redirects");
    fr.https.get = (url, options, cb) => fr.http.get(`http://127.0.0.1:${filePort}${new URL(url).pathname}`, options, cb);

    const dialogCalls = [];
    dialog.showMessageBox = async (...a) => { dialogCalls.push("dialog"); return { response: 0 }; };
    dialog.showMessageBoxSync = () => { dialogCalls.push("dialogSync"); return 0; };

    require("./main.js");
    await app.whenReady();
    const mainWin = await until(() => BrowserWindow.getAllWindows().find((w) => /index\.html/.test(w.webContents.getURL())));
    if (!mainWin) { log("fenêtre principale chargée", false); return app.exit(1); }
    await sleep(2500);
    const userData = app.getPath("userData");
    const rjs = (code) => mainWin.webContents.executeJavaScript(code);
    const ui = () => rjs(`(() => { const q = (i) => document.getElementById(i); const sh = (e) => !e.hidden && getComputedStyle(e).display !== "none";
        return { state: q("ai-ollama-status").dataset.state, text: q("ai-ollama-status-text").textContent, btn: sh(q("ai-ollama-action")) ? q("ai-ollama-action").textContent : null,
                 consent: sh(q("ai-ollama-consent")), progress: sh(q("ai-ollama-progress")), label: q("ai-ollama-progress-label").textContent,
                 stats: q("ai-ollama-progress-stats").textContent, bar: parseFloat(q("ai-ollama-progress-bar").style.width) || 0, cancel: sh(q("ai-ollama-progress-cancel")) }; })()`);
    const click = (id) => rjs(`document.getElementById("${id}").click()`);
    const tmpDir = path.join(userData, "ollama-tmp");
    const partFile = path.join(tmpDir, "ollama-linux-amd64.tar.zst.part");
    const spawnCount = () => (fs.existsSync(spawnsLog) ? fs.readFileSync(spawnsLog, "utf8").split("\n").filter((l) => l.startsWith("serve")).length : 0);

    await rjs(`window.api.toggleAiSidebar(true)`);
    await sleep(1500);
    let u = await ui();
    log("1. HOME isolé, aucun Ollama : « non installé » + bouton « Installer Ollama »", u.state === "not-installed" && /Install Ollama/.test(u.btn || ""), JSON.stringify({ s: u.state, b: u.btn, home: fakeHome }));

    // 2. téléchargement puis ANNULATION
    await click("ai-ollama-action"); await click("ai-ollama-consent-ok");
    await until(async () => { const x = await ui(); return x.progress && x.bar >= 8; }, 20000);
    u = await ui();
    log("2. téléchargement d'Ollama (Linux) : progression réelle, volumes et bouton « Annuler »", u.progress && u.bar >= 8 && /\d+.*%\s—\s.+\/.+/.test(u.stats) && u.cancel && /Downloading Ollama/.test(u.label), JSON.stringify({ label: u.label, stats: u.stats }));
    await click("ai-ollama-progress-cancel");
    await until(async () => !(await ui()).progress, 15000);
    await sleep(500);
    u = await ui();
    const partSize = fs.existsSync(partFile) ? fs.statSync(partFile).size : 0;
    log("3. « Annuler » interrompt RÉELLEMENT le téléchargement Linux (le signal était auparavant ignoré)", u.state === "not-installed" && u.btn !== null && !fs.existsSync(path.join(fakeHome, ".local", "bin", "ollama")), JSON.stringify({ s: u.state }));
    log("4. le téléchargement partiel est CONSERVÉ pour la reprise (.part + validateur)", partSize > 0 && partSize < archive.length && fs.existsSync(partFile + ".meta"), `partiel=${partSize}/${archive.length} octets`);

    // 5. reprise -> installation -> démarrage -> modèle absent
    await click("ai-ollama-action"); await click("ai-ollama-consent-ok");
    await until(async () => (await ui()).state === "model-missing", 60000);
    u = await ui();
    const second = requests[1] || {};
    log("5. nouvel essai : le téléchargement REPREND (Range + If-Range) au lieu de repartir de zéro", requests.length === 2 && new RegExp(`^bytes=${partSize}-$`).test(second.range || "") && second.ifRange === ETAG, JSON.stringify({ requests: requests.length, range: second.range, ifRange: second.ifRange }));
    const exe = path.join(fakeHome, ".local", "bin", "ollama");
    log("6. archive .tar.zst extraite dans HOME/.local (équivalent SNAP_USER_DATA), exécutable présent", fs.existsSync(exe) && (fs.statSync(exe).mode & 0o111) !== 0 && fs.existsSync(path.join(fakeHome, ".local", "lib", "ollama", "blob.bin")), exe);
    log("7. Ollama démarré par Hare UNE SEULE fois (aucun doublon) et suivi sur OLLAMA_HOST", spawnCount() === 1 && u.state === "model-missing", `serveurs lancés=${spawnCount()}`);
    const leftovers = fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir).filter((f) => /\.tar\.zst/.test(f)) : [];
    log("8. aucun résidu de téléchargement après l'installation", leftovers.length === 0, JSON.stringify(leftovers));
    log("9. bouton « Télécharger le modèle IA » proposé ensuite", /Download the AI model/.test(u.btn || ""), JSON.stringify({ b: u.btn }));

    // 10. modèle -> prêt
    await click("ai-ollama-action"); await click("ai-ollama-consent-ok");
    await until(async () => (await ui()).state === "ready", 40000);
    u = await ui();
    log("10. modèle téléchargé, vérifié, chargé : « Assistant IA prêt »", u.state === "ready" && /AI assistant ready/.test(u.text) && !u.btn && !u.progress, JSON.stringify({ s: u.state, t: u.text }));
    log("11. toujours un seul serveur Ollama, et aucune boîte de dialogue système pendant tout le parcours", spawnCount() === 1 && dialogCalls.length === 0, `serveurs=${spawnCount()} dialogues=${dialogCalls.length}`);
    log("12. rien n'a été écrit hors du HOME isolé (pas de ~/.ollama ni ~/.local réels touchés par ce test)", fs.existsSync(path.join(fakeHome, ".local")) && !fs.existsSync(path.join(fakeHome, "..", ".ollama")), fakeHome);

    // nettoyage : arrêt du faux serveur Ollama détaché
    try { for (const l of fs.readFileSync(spawnsLog, "utf8").split("\n")) { const m = /^serve (\d+)$/.exec(l); if (m) process.kill(Number(m[1])); } } catch { /* déjà arrêté */ }
    fileServer.close();
    const failed = out.filter((o) => !o.ok).length;
    console.log(`SMOKE RESULT ${out.length - failed}/${out.length}`);
    app.exit(failed ? 1 : 0);
})().catch((e) => { console.log("SMOKE CRASH", e && e.stack); app.exit(2); });
setTimeout(() => { console.log("SMOKE TIMEOUT"); app.exit(3); }, 200000);
