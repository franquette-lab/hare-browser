"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { createOllamaService, resolveBaseUrl, downloadFile, classifyPullError, EXPECTED_PUBLISHER, SIGNATURE_SCRIPT, bringWindowToFront } = require("../ollama-service.js");
const { createMockOllama, createFakeSpawn, createFakeFs, createFakeReg, WIN_ENV, WIN_EXE, WIN_APP, FAST } = require("./helpers.js");

const MODEL = "qwen2.5:1.5b";
const DEAD_PORT_URL = "http://127.0.0.1:9"; // aucun serveur

/** Service « Windows » avec faux FS / registre / spawn, branché sur un faux serveur. */
function winService({ files = [], reg = {}, spawn, baseUrl, env = WIN_ENV, extra = {} } = {}) {
    const fakeFs = createFakeFs(new Set(files));
    const svc = createOllamaService({
        platform: "win32", env, fs: fakeFs, baseUrl,
        spawn: spawn || createFakeSpawn(), execFile: createFakeReg(reg),
        userDataPath: os.tmpdir(), timeouts: FAST, ...extra
    });
    return { svc, fakeFs };
}

/* ======================= Adresse (OLLAMA_HOST) ======================= */
test("resolveBaseUrl respecte OLLAMA_HOST comme le client officiel", () => {
    assert.equal(resolveBaseUrl({}), "http://127.0.0.1:11434");
    assert.equal(resolveBaseUrl({ OLLAMA_HOST: "0.0.0.0:11500" }), "http://127.0.0.1:11500");
    assert.equal(resolveBaseUrl({ OLLAMA_HOST: "192.168.1.5" }), "http://192.168.1.5:11434");
    assert.equal(resolveBaseUrl({ OLLAMA_HOST: "http://localhost:9999" }), "http://127.0.0.1:9999");
    assert.equal(resolveBaseUrl({ OLLAMA_HOST: "https://exemple.org" }), "http://127.0.0.1:11434");
});

/* ======================= 1. Ollama totalement absent ======================= */
test("absent : ni exécutable, ni serveur → state=absent (chemins Windows testés)", async () => {
    const { svc } = winService({ baseUrl: DEAD_PORT_URL });
    const d = await svc.detect();
    assert.equal(d.state, "absent");
    assert.equal((await svc.inspectStatus(MODEL)).state, "not-installed");
});

test("absent + utilisateur refuse l'installation → rien n'est téléchargé ni lancé", async () => {
    const spawn = createFakeSpawn();
    let installCalls = 0;
    const { svc } = winService({ baseUrl: DEAD_PORT_URL, spawn });
    const r = await svc.ensureRunning({ confirmInstall: async () => false, install: async () => { installCalls++; } });
    assert.deepEqual(r, { ok: false, reason: "install-declined" });
    assert.equal(installCalls, 0);
    assert.equal(spawn.calls.length, 0);
});

test("absent + pas de hooks d'installation (ouverture passive du volet) → aucune boîte, aucun effet", async () => {
    const spawn = createFakeSpawn();
    const { svc } = winService({ baseUrl: DEAD_PORT_URL, spawn });
    assert.deepEqual(await svc.ensureRunning({}), { ok: false, reason: "absent" });
    assert.equal(spawn.calls.length, 0);
});

test("absent + accepte : l'installeur lance le serveur tout seul → Hare n'en lance AUCUN second", async () => {
    const mock = createMockOllama({ models: [MODEL] });
    const port = await mock.listen(); await mock.close();           // port réservé, serveur arrêté
    const spawn = createFakeSpawn();
    const { svc, fakeFs } = winService({ baseUrl: `http://127.0.0.1:${port}`, spawn });
    const states = [];
    const r = await svc.ensureRunning({
        confirmInstall: async () => true,
        onState: (s) => states.push(s.state),
        install: async () => {                                         // simule OllamaSetup.exe /VERYSILENT
            fakeFs.files.add(WIN_EXE); fakeFs.files.add(WIN_APP);
            setTimeout(() => mock.listen(port), 150);                  // « ollama app.exe » lancé par l'installeur
        }
    });
    await mock.close();
    assert.equal(r.ok, true);
    assert.deepEqual(states, ["installing", "starting"]);
    assert.equal(spawn.calls.length, 0, "aucun second serveur ne doit être lancé");
});

test("absent + accepte mais l'installeur échoue → OLLAMA_INSTALL_FAILED avec la cause", async () => {
    const { svc } = winService({ baseUrl: DEAD_PORT_URL });
    await assert.rejects(
        svc.ensureRunning({ confirmInstall: async () => true, install: async () => { throw new Error("code 5"); } }),
        (e) => e.code === "OLLAMA_INSTALL_FAILED" && /code 5/.test(e.cause.message)
    );
});

test("installé sans serveur au bout de la période de grâce → démarrage officiel unique, détecté sans redémarrer Hare", async () => {
    const mock = createMockOllama();
    const port = await mock.listen(); await mock.close();
    const spawn = createFakeSpawn(() => setTimeout(() => mock.listen(port), 50));
    const { svc, fakeFs } = winService({ baseUrl: `http://127.0.0.1:${port}`, spawn, extra: { timeouts: { ...FAST, postInstallGrace: 150 } } });
    const r = await svc.ensureRunning({
        confirmInstall: async () => true,
        install: async () => { fakeFs.files.add(WIN_EXE); fakeFs.files.add(WIN_APP); }   // PATH du processus inchangé
    });
    await mock.close();
    assert.equal(r.ok, true);
    assert.equal(spawn.calls.length, 1);
    assert.equal(spawn.calls[0].cmd, WIN_APP);
});

/* ======================= 2. Installé mais arrêté ======================= */
test("installé arrêté (chemin par défaut Windows, hors PATH) → installed-stopped", async () => {
    const { svc } = winService({ files: [WIN_EXE], baseUrl: DEAD_PORT_URL });
    const d = await svc.detect();
    assert.equal(d.state, "installed-stopped");
    assert.equal(d.exePath, WIN_EXE);
    assert.equal(d.source, "default-install");
    assert.equal((await svc.inspectStatus(MODEL)).state, "stopped");
});

test("installé dans un dossier personnalisé → retrouvé par la clé de désinstallation du registre", async () => {
    const custom = "D:\\Outils\\Ollama\\";
    const { svc } = winService({ files: ["D:\\Outils\\Ollama\\ollama.exe"], reg: { installLocation: custom }, baseUrl: DEAD_PORT_URL });
    const d = await svc.detect();
    assert.equal(d.state, "installed-stopped");
    assert.equal(d.source, "registry");
});

test("installé mais absent du PATH du processus : PATH utilisateur du registre (avec %USERPROFILE%)", async () => {
    const { svc } = winService({
        files: ["C:\\Users\\Alice\\bin\\ollama.exe"], baseUrl: DEAD_PORT_URL,
        reg: { userPath: "%USERPROFILE%\\bin;C:\\Autre" }
    });
    const d = await svc.detect();
    assert.equal(d.state, "installed-stopped");
    assert.equal(d.source, "user-path");
});

test("installé arrêté : démarrage via « ollama app.exe --hide --fast-startup », UNE seule fois même en appels concurrents", async () => {
    const mock = createMockOllama({ models: [MODEL] });
    const port = await mock.listen(); await mock.close();
    const spawn = createFakeSpawn(() => setTimeout(() => mock.listen(port), 80));
    const { svc } = winService({ files: [WIN_EXE, WIN_APP], baseUrl: `http://127.0.0.1:${port}`, spawn });
    const [a, b, c] = await Promise.all([svc.ensureRunning({}), svc.ensureRunning({}), svc.ensureRunning({})]);
    await mock.close();
    assert.ok(a.ok && b.ok && c.ok);
    assert.equal(spawn.calls.length, 1);
    assert.equal(spawn.calls[0].cmd, WIN_APP);
    assert.deepEqual(spawn.calls[0].args, ["--hide", "--fast-startup"]);
});

test("sans « ollama app.exe » : repli sur « ollama serve » ; s'il plante, l'erreur est immédiate et explicite", async () => {
    const spawn = createFakeSpawn((child) => child.emit("exit", 1, null));
    const { svc } = winService({ files: [WIN_EXE], baseUrl: DEAD_PORT_URL, spawn });
    const t0 = Date.now();
    await assert.rejects(svc.ensureRunning({}), (e) => e.code === "OLLAMA_SERVE_EXITED" && /ollama-serve\.log/.test(e.message));
    assert.ok(Date.now() - t0 < 2000, "échec rapide, pas d'attente de 60 s");
    assert.deepEqual(spawn.calls[0].args, ["serve"]);
});

test("un autre service occupe le port → refus clair, aucun lancement", async () => {
    const other = http.createServer((q, r) => { r.statusCode = 404; r.end("autre service"); });
    await new Promise((r) => other.listen(0, "127.0.0.1", r));
    const spawn = createFakeSpawn();
    const { svc } = winService({ files: [WIN_EXE], baseUrl: `http://127.0.0.1:${other.address().port}`, spawn });
    assert.equal((await svc.inspectStatus(MODEL)).state, "port-conflict");
    await assert.rejects(svc.ensureRunning({}), (e) => e.code === "OLLAMA_PORT_CONFLICT");
    assert.equal(spawn.calls.length, 0);
    await new Promise((r) => other.close(r));
});

/* ======================= 3. Installé et fonctionnel ======================= */
test("déjà opérationnel : aucune installation, aucun lancement (installation préexistante intacte)", async () => {
    const mock = createMockOllama({ models: [MODEL], loaded: [MODEL] });
    const port = await mock.listen();
    const spawn = createFakeSpawn();
    let touched = false;
    const { svc } = winService({ baseUrl: `http://127.0.0.1:${port}`, spawn }); // même sans exécutable connu
    const r = await svc.ensureReady(MODEL, { confirmInstall: async () => { touched = true; return true; }, install: async () => { touched = true; }, confirmPull: async () => { touched = true; return true; } });
    await mock.close();
    assert.deepEqual(r, { ok: true, state: "ready" });
    assert.equal(touched, false);
    assert.equal(spawn.calls.length, 0);
    assert.equal(mock.state.pullCalls, 0);
});

/* ======================= 4. Modèle absent ======================= */
test("modèle absent + refus → rien n'est téléchargé", async () => {
    const mock = createMockOllama();
    const port = await mock.listen();
    const { svc } = winService({ baseUrl: `http://127.0.0.1:${port}` });
    const r = await svc.ensureReady(MODEL, { confirmPull: async () => false });
    await mock.close();
    assert.deepEqual(r, { ok: false, reason: "pull-declined" });
    assert.equal(mock.state.pullCalls, 0);
});

test("modèle absent + accord → progression réelle monotone, vérification, chargement, état ready", async () => {
    const mock = createMockOllama();
    const port = await mock.listen();
    const { svc } = winService({ baseUrl: `http://127.0.0.1:${port}` });
    const percents = [], states = [];
    const r = await svc.ensureReady(MODEL, {
        confirmPull: async () => true,
        onProgress: (p) => percents.push(p.percent),
        onState: (s) => states.push(s.state)
    });
    await mock.close();
    assert.deepEqual(r, { ok: true, state: "ready" });
    assert.ok(percents.length >= 4);
    for (let i = 1; i < percents.length; i++) assert.ok(percents[i] >= percents[i - 1], "progression non monotone");
    assert.equal(Math.round(percents.at(-1)), 100);
    assert.ok(mock.state.models.includes(MODEL) && mock.state.loaded.includes(MODEL));
    assert.equal(states[0], "downloading-model");
    assert.equal(states.at(-1), "ready");
});

test("deux demandes simultanées pendant la préparation → un seul téléchargement", async () => {
    const mock = createMockOllama();
    const port = await mock.listen();
    const { svc } = winService({ baseUrl: `http://127.0.0.1:${port}` });
    const hooks = { confirmPull: async () => true };
    const [a, b] = await Promise.all([svc.ensureReady(MODEL, hooks), svc.ensureReady(MODEL, hooks)]);
    await mock.close();
    assert.ok(a.ok && b.ok);
    assert.equal(mock.state.pullCalls, 1);
});

/* ======================= 5. Téléchargement interrompu ======================= */
test("modèle : coupure réseau en cours de route → reprise automatique et succès", async () => {
    const mock = createMockOllama({ pullMode: "drop-first" });
    const port = await mock.listen();
    const { svc } = winService({ baseUrl: `http://127.0.0.1:${port}` });
    const r = await svc.ensureReady(MODEL, { confirmPull: async () => true });
    await mock.close();
    assert.equal(r.ok, true);
    assert.equal(mock.state.pullCalls, 2);
});

test("modèle : coupures répétées → échec explicite OLLAMA_PULL_INTERRUPTED après les essais", async () => {
    const mock = createMockOllama({ pullMode: "drop-always" });
    const port = await mock.listen();
    const { svc } = winService({ baseUrl: `http://127.0.0.1:${port}` });
    await assert.rejects(svc.ensureReady(MODEL, { confirmPull: async () => true }), (e) => e.code === "OLLAMA_PULL_INTERRUPTED");
    await mock.close();
    assert.equal(mock.state.pullCalls, 4);
});

test("modèle : hors-ligne → erreur réseau classée ; disque plein → pas de nouvel essai inutile", async () => {
    const net = createMockOllama({ pullMode: "error-network" });
    const p1 = await net.listen();
    await assert.rejects(winService({ baseUrl: `http://127.0.0.1:${p1}` }).svc.ensureReady(MODEL, { confirmPull: async () => true }),
        (e) => e.code === "OLLAMA_PULL_FAILED" && e.kind === "network");
    await net.close();
    const disk = createMockOllama({ pullMode: "error-disk" });
    const p2 = await disk.listen();
    await assert.rejects(winService({ baseUrl: `http://127.0.0.1:${p2}` }).svc.ensureReady(MODEL, { confirmPull: async () => true }),
        (e) => e.code === "OLLAMA_PULL_FAILED" && e.kind === "disk");
    assert.equal(disk.state.pullCalls, 1);
    await disk.close();
    assert.equal(classifyPullError("write: There is not enough space on the disk."), "disk");
});

test("modèle : annulation par l'utilisateur pendant le téléchargement → OLLAMA_ABORTED", async () => {
    const mock = createMockOllama();
    const port = await mock.listen();
    const { svc } = winService({ baseUrl: `http://127.0.0.1:${port}` });
    const ac = new AbortController();
    await assert.rejects(
        svc.ensureReady(MODEL, { confirmPull: async () => true, signal: ac.signal, onProgress: (p) => { if (p.percent > 0) ac.abort(); } }),
        (e) => e.code === "OLLAMA_ABORTED"
    );
    await mock.close();
});

/** Serveur de fichier : mode "cut-first" coupe la 1re réponse à moitié et exige Range ensuite. */
function createFileServer(payload, mode) {
    const log = [];
    const server = http.createServer((req, res) => {
        log.push({ url: req.url, range: req.headers.range || null });
        if (req.url === "/missing") { res.statusCode = 404; return res.end("nope"); }
        const range = /bytes=(\d+)-/.exec(req.headers.range || "");
        const start = range && mode !== "ignore-range" ? Number(range[1]) : 0;
        const body = payload.subarray(start);
        const headers = { "Content-Length": body.length };
        if (range && mode !== "ignore-range") { res.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${payload.length - 1}/${payload.length}` }); }
        else res.writeHead(200, headers);
        if (mode === "cut-first" && log.length === 1) { res.write(body.subarray(0, Math.floor(body.length / 2))); return setTimeout(() => res.destroy(), 30); }
        if (mode === "slow") { res.write(body.subarray(0, 1000)); return; }
        res.end(body);
    });
    return { server, log, listen: () => new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port))), close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "hare-test-"));
const payload = crypto.randomBytes(600 * 1024);
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");

test("installeur : coupure à mi-parcours → reprise par Range, fichier identique, .part nettoyé", async () => {
    const srv = createFileServer(payload, "cut-first"); const port = await srv.listen();
    const dir = tmp(), dest = path.join(dir, "OllamaSetup.exe");
    await downloadFile({ urls: `http://127.0.0.1:${port}/f`, destination: dest, transport: http, retryDelayMs: 5 });
    await srv.close();
    assert.equal(sha(fs.readFileSync(dest)), sha(payload));
    assert.equal(srv.log.length, 2);
    assert.match(srv.log[1].range, /^bytes=\d+-$/);
    assert.ok(!fs.existsSync(dest + ".part"));
});

test("installeur : serveur qui ignore Range (200) → on repart de zéro et le fichier reste correct", async () => {
    const srv = createFileServer(payload, "ignore-range"); const port = await srv.listen();
    const dir = tmp(), dest = path.join(dir, "a.exe");
    fs.writeFileSync(dest + ".part", payload.subarray(0, 1000));        // reste d'un essai précédent
    await downloadFile({ urls: `http://127.0.0.1:${port}/f`, destination: dest, transport: http });
    await srv.close();
    assert.equal(sha(fs.readFileSync(dest)), sha(payload));
});

test("installeur : 1re source en 404 → bascule sur la source de secours", async () => {
    const srv = createFileServer(payload, "ok"); const port = await srv.listen();
    const dir = tmp(), dest = path.join(dir, "b.exe");
    const r = await downloadFile({ urls: [`http://127.0.0.1:${port}/missing`, `http://127.0.0.1:${port}/f`], destination: dest, transport: http });
    await srv.close();
    assert.match(r.url, /\/f$/);
    assert.equal(sha(fs.readFileSync(dest)), sha(payload));
});

test("installeur : source injoignable partout → OLLAMA_DOWNLOAD_FAILED (réseau coupé), aucun fichier laissé", async () => {
    const dir = tmp(), dest = path.join(dir, "c.exe");
    await assert.rejects(downloadFile({ urls: ["http://127.0.0.1:9/x"], destination: dest, transport: http, retries: 1, retryDelayMs: 5 }),
        (e) => e.code === "OLLAMA_DOWNLOAD_FAILED");
    assert.ok(!fs.existsSync(dest) && !fs.existsSync(dest + ".part"));
});

test("installeur : annulation pendant le téléchargement → OLLAMA_ABORTED, rien ne reste sur le disque", async () => {
    const srv = createFileServer(payload, "slow"); const port = await srv.listen();
    const dir = tmp(), dest = path.join(dir, "d.exe");
    const ac = new AbortController();
    await assert.rejects(downloadFile({
        urls: `http://127.0.0.1:${port}/f`, destination: dest, transport: http, signal: ac.signal,
        onProgress: (p) => { if (p.receivedBytes > 0) ac.abort(); }
    }), (e) => e.code === "OLLAMA_ABORTED");
    await srv.close();
    assert.ok(!fs.existsSync(dest) && !fs.existsSync(dest + ".part"));
});

const OK_SIG = { Status: "Valid", StatusMessage: "Signature verified.", Publisher: "Ollama Inc.", Subject: "CN=Ollama Inc., O=Ollama Inc., L=Toronto, S=Ontario, C=CA", Thumbprint: "ABCDEF" };

/** Service d'installation sur vrai système de fichiers ; `powershell` simule Get-AuthenticodeSignature. */
function installService({ powershell, installerExit = 0, calls = [] }) {
    const okFs = { ...fs, promises: { statfs: async () => ({ bavail: 1e9, bsize: 4096 }) } };
    return createOllamaService({
        platform: "win32", env: WIN_ENV, fs: okFs, path, baseUrl: DEAD_PORT_URL, timeouts: FAST,
        execFile: (file, args, opts, cb) => {
            calls.push({ file, args, env: opts && opts.env });
            if (/powershell\.exe$/i.test(file)) return powershell(cb);
            cb(installerExit ? Object.assign(new Error("x"), { code: installerExit }) : null);
        }
    });
}
const psReturns = (obj) => (cb) => cb(null, "WARNING: bruit éventuel\r\n" + JSON.stringify(obj) + "\r\n");

test("SIGNATURE_SCRIPT : chemin par variable d'environnement, aucune interpolation, aucun guillemet double", () => {
    assert.ok(!SIGNATURE_SCRIPT.includes('"'));
    assert.match(SIGNATURE_SCRIPT, /-LiteralPath \$env:HARE_VERIFY_PATH/);
    assert.equal(EXPECTED_PUBLISHER, "Ollama Inc.");
});

test("installeur : annulation alors que l'ouverture du fichier est encore en cours → aucun .part recréé (disque lent / antivirus)", async () => {
    // Ouverture de fichier volontairement lente : reproduit à coup sûr la course annulation / création du .part.
    const slowOpenFs = {
        ...fs,
        createWriteStream: (p, o) => fs.createWriteStream(p, {
            ...o,
            fs: { open: (pa, fl, mo, cb) => setTimeout(() => fs.open(pa, fl, mo, cb), 60), close: fs.close, write: fs.write, writev: fs.writev }
        })
    };
    const srv = createFileServer(payload, "slow"); const port = await srv.listen();
    const dir = tmp(), dest = path.join(dir, "slow.exe");
    const ac = new AbortController();
    await assert.rejects(downloadFile({
        urls: `http://127.0.0.1:${port}/f`, destination: dest, transport: http, signal: ac.signal, fs: slowOpenFs,
        onProgress: () => ac.abort()
    }), (e) => e.code === "OLLAMA_ABORTED");
    await new Promise((r) => setTimeout(r, 300)); // laisse toute ouverture tardive se terminer
    await srv.close();
    assert.deepEqual(fs.readdirSync(dir), [], "aucun fichier résiduel (.part) ne doit subsister");
});

test("installation Windows : téléchargement → vérification de signature → installeur silencieux, dossier privé nettoyé", async () => {
    const srv = createFileServer(payload, "ok"); const port = await srv.listen();
    const calls = [], phases = [], dir = tmp();
    await installService({ powershell: psReturns(OK_SIG), calls }).installOllamaWindows({
        tmpDir: dir, transport: http, urls: [`http://127.0.0.1:${port}/f`], onProgress: (p) => { if (!phases.includes(p.phase)) phases.push(p.phase); }
    });
    await srv.close();
    assert.deepEqual(phases, ["download", "verify", "install"], "la signature doit être vérifiée AVANT l'installation");
    assert.match(calls[0].file, /powershell\.exe$/i);
    assert.deepEqual(calls[0].args.slice(0, 3), ["-NoProfile", "-NonInteractive", "-Command"]);
    assert.match(calls[0].env.HARE_VERIFY_PATH, /OllamaSetup\.exe$/);
    assert.deepEqual(calls[1].args, ["/VERYSILENT", "/NORESTART", "/SUPPRESSMSGBOXES"]);
    assert.equal(calls[1].file, calls[0].env.HARE_VERIFY_PATH, "on exécute exactement le fichier vérifié");
    assert.deepEqual(fs.readdirSync(dir), [], "dossier temporaire supprimé");
});

test("installation Windows : code de sortie ≠ 0 → erreur typée, dossier nettoyé", async () => {
    const srv = createFileServer(payload, "ok"); const port = await srv.listen();
    const dir = tmp();
    await assert.rejects(installService({ powershell: psReturns(OK_SIG), installerExit: 2 }).installOllamaWindows({ tmpDir: dir, transport: http, urls: [`http://127.0.0.1:${port}/f`] }),
        (e) => e.code === "OLLAMA_INSTALLER_EXIT" && e.exitCode === 2);
    await srv.close();
    assert.deepEqual(fs.readdirSync(dir), []);
});

const REFUSALS = [
    ["signature absente", psReturns({ Status: "NotSigned", StatusMessage: "The file is not digitally signed.", Publisher: "" }), "OLLAMA_SIGNATURE_INVALID"],
    ["fichier altéré (HashMismatch)", psReturns({ Status: "HashMismatch", StatusMessage: "The contents of the file have been altered.", Publisher: "Ollama Inc." }), "OLLAMA_SIGNATURE_INVALID"],
    ["chaîne de confiance invalide", psReturns({ Status: "UnknownError", StatusMessage: "A certificate chain could not be built to a trusted root authority.", Publisher: "Ollama Inc." }), "OLLAMA_SIGNATURE_INVALID"],
    ["signature valide mais autre éditeur", psReturns({ ...OK_SIG, Publisher: "Evil Corp" }), "OLLAMA_SIGNATURE_PUBLISHER"],
    ["éditeur approchant « Ollama Inc » (sans point)", psReturns({ ...OK_SIG, Publisher: "Ollama Inc" }), "OLLAMA_SIGNATURE_PUBLISHER"],
    ["éditeur approchant « Ollama Inc. Ltd »", psReturns({ ...OK_SIG, Publisher: "Ollama Inc. Ltd" }), "OLLAMA_SIGNATURE_PUBLISHER"],
    ["éditeur vide", psReturns({ ...OK_SIG, Publisher: "" }), "OLLAMA_SIGNATURE_PUBLISHER"],
    ["PowerShell introuvable / bloqué", (cb) => cb(Object.assign(new Error("spawn powershell.exe ENOENT"), { code: "ENOENT" })), "OLLAMA_SIGNATURE_UNVERIFIABLE"],
    ["PowerShell dépasse le délai", (cb) => cb(Object.assign(new Error("timeout"), { killed: true })), "OLLAMA_SIGNATURE_UNVERIFIABLE"],
    ["réponse illisible", (cb) => cb(null, "pas du json"), "OLLAMA_SIGNATURE_UNVERIFIABLE"]
];
for (const [label, powershell, code] of REFUSALS) {
    test(`signature refusée (${label}) → ${code}, l'installeur n'est JAMAIS exécuté, rien ne reste sur le disque`, async () => {
        const srv = createFileServer(payload, "ok"); const port = await srv.listen();
        const calls = [], dir = tmp();
        await assert.rejects(installService({ powershell, calls }).installOllamaWindows({ tmpDir: dir, transport: http, urls: [`http://127.0.0.1:${port}/f`] }),
            (e) => e.code === code);
        await srv.close();
        assert.equal(calls.filter((c) => !/powershell\.exe$/i.test(c.file)).length, 0, "l'installeur ne doit pas être lancé");
        assert.deepEqual(fs.readdirSync(dir), []);
    });
}

test("éditeur : comparaison insensible à la casse, mais exacte sur le nom", async () => {
    const svc = installService({ powershell: psReturns({ ...OK_SIG, Publisher: "ollama inc." }) });
    const r = await svc.verifyInstallerSignature(path.join(tmp(), "x.exe"));
    assert.equal(r.publisher, "ollama inc.");
});

test("signature invalide pendant l'installation guidée : l'erreur dédiée n'est pas masquée par « installation échouée »", async () => {
    const { svc } = winService({ baseUrl: DEAD_PORT_URL });
    await assert.rejects(
        svc.ensureRunning({ confirmInstall: async () => true, install: async () => { throw Object.assign(new Error("x"), { code: "OLLAMA_SIGNATURE_PUBLISHER", publisher: "Evil" }); } }),
        (e) => e.code === "OLLAMA_SIGNATURE_PUBLISHER" && e.publisher === "Evil"
    );
});

test("installation Windows : disque presque plein → OLLAMA_DISK_SPACE avant tout téléchargement", async () => {
    const lowFs = { ...fs, promises: { statfs: async () => ({ bavail: 1000, bsize: 4096 }) } };
    const svc = createOllamaService({ platform: "win32", env: WIN_ENV, fs: lowFs, path, baseUrl: DEAD_PORT_URL, timeouts: FAST, execFile: () => {} });
    await assert.rejects(svc.installOllamaWindows({ tmpDir: tmp(), transport: http, urls: ["http://127.0.0.1:9/x"] }), (e) => e.code === "OLLAMA_DISK_SPACE");
});

/* ======================= Démarrage après installation : 45 s max, poursuite immédiate ======================= */
test("délais PAR DÉFAUT : le serveur lancé par l'installeur est détecté dès qu'il répond (pas d'attente de 45 s)", async () => {
    const mock = createMockOllama({ models: [MODEL] });
    const port = await mock.listen(); await mock.close();
    const spawn = createFakeSpawn();
    const fakeFs = createFakeFs(new Set());
    const svc = createOllamaService({ platform: "win32", env: WIN_ENV, fs: fakeFs, baseUrl: `http://127.0.0.1:${port}`, spawn, execFile: createFakeReg(), userDataPath: os.tmpdir() }); // aucune surcharge de délai
    const t0 = Date.now();
    const r = await svc.ensureRunning({
        confirmInstall: async () => true,
        install: async () => { fakeFs.files.add(WIN_EXE); setTimeout(() => mock.listen(port), 300); }
    });
    const elapsed = Date.now() - t0;
    await mock.close();
    assert.equal(r.ok, true);
    assert.ok(elapsed < 3500, `a attendu ${elapsed} ms au lieu de poursuivre dès la réponse`);
    assert.equal(spawn.calls.length, 0);
});

test("Réessayer : après un échec de démarrage, un nouvel essai fonctionne (aucun échec mis en cache)", async () => {
    const mock = createMockOllama({ models: [MODEL] });
    const port = await mock.listen(); await mock.close();
    let attempt = 0;
    const spawn = createFakeSpawn((child) => { attempt++; if (attempt === 1) child.emit("exit", 1, null); else setTimeout(() => mock.listen(port), 50); });
    const { svc } = winService({ files: [WIN_EXE], baseUrl: `http://127.0.0.1:${port}`, spawn });
    await assert.rejects(svc.ensureReady(MODEL, {}), (e) => e.code === "OLLAMA_SERVE_EXITED");
    const retry = await svc.ensureReady(MODEL, {});
    await mock.close();
    assert.deepEqual(retry, { ok: true, state: "ready" });
    assert.equal(spawn.calls.length, 2);
});

/* ======================= 7. Modèle téléchargé mais impossible à charger ======================= */
test("mémoire insuffisante → OLLAMA_MODEL_OUT_OF_MEMORY + état model-load-failed publié", async () => {
    const mock = createMockOllama({ models: [MODEL], generateMode: "oom" });
    const port = await mock.listen();
    const { svc } = winService({ baseUrl: `http://127.0.0.1:${port}` });
    const states = [];
    await assert.rejects(svc.ensureReady(MODEL, { onState: (s) => states.push(s) }), (e) => e.code === "OLLAMA_MODEL_OUT_OF_MEMORY" && /system memory/.test(e.message));
    await mock.close();
    assert.equal(states.at(-1).state, "model-load-failed");
    assert.match(states.at(-1).error.message, /memory/);
});

test("chargement qui ne répond jamais → OLLAMA_MODEL_LOAD_TIMEOUT (Hare n'est pas bloqué)", async () => {
    const mock = createMockOllama({ models: [MODEL], generateMode: "hang" });
    const port = await mock.listen();
    const { svc } = winService({ baseUrl: `http://127.0.0.1:${port}` });
    const t0 = Date.now();
    await assert.rejects(svc.loadModel(MODEL, { timeoutMs: 200 }), (e) => e.code === "OLLAMA_MODEL_LOAD_TIMEOUT");
    assert.ok(Date.now() - t0 < 1500);
    await mock.close();
});

test("le préchargement transmet num_ctx pour éviter un second chargement du modèle", async () => {
    const mock = createMockOllama({ models: [MODEL] });
    let seen = null;
    mock.server.on("request", (req) => { if (req.url === "/api/generate") { let b = ""; req.on("data", (c) => { b += c; }); req.on("end", () => { seen = JSON.parse(b); }); } });
    const port = await mock.listen();
    const { svc } = winService({ baseUrl: `http://127.0.0.1:${port}` });
    await svc.ensureReady(MODEL, { numCtx: 16384 });
    await mock.close();
    assert.equal(seen.options.num_ctx, 16384);
});

/* ======================= Fenêtre d'Ollama ouverte devant Hare : retour au premier plan ======================= */
function fakeWindow({ minimized = false, visible = true, onTop = false, canFocus = true, destroyed = false } = {}) {
    const calls = []; const st = { minimized, visible, onTop, focused: false, destroyed };
    return {
        calls, st,
        isDestroyed: () => st.destroyed,
        isMinimized: () => st.minimized, restore() { calls.push("restore"); st.minimized = false; },
        isVisible: () => st.visible, show() { calls.push("show"); st.visible = true; },
        isAlwaysOnTop: () => st.onTop, setAlwaysOnTop(v) { calls.push(`onTop:${v}`); st.onTop = v; },
        moveTop() { calls.push("moveTop"); }, focus() { calls.push("focus"); st.focused = canFocus; },
        isFocused: () => st.focused, flashFrame(v) { calls.push(`flash:${v}`); }
    };
}

test("premier plan : Hare passe devant l'interface d'Ollama, puis alwaysOnTop est RESTAURÉ (jamais permanent)", () => {
    const timers = []; const w = fakeWindow();
    assert.equal(bringWindowToFront(w, { setTimer: (fn) => timers.push(fn) }), true);
    assert.deepEqual(w.calls, ["onTop:true", "moveTop", "focus"]);
    assert.equal(w.st.onTop, true, "temporairement au-dessus");
    timers.forEach((fn) => fn());
    assert.equal(w.st.onTop, false, "état d'origine restauré");
});

test("premier plan : fenêtre réduite → restaurée ; fenêtre masquée → affichée (avant toute chose)", () => {
    const w = fakeWindow({ minimized: true, visible: false });
    bringWindowToFront(w, { setTimer: () => {} });
    assert.deepEqual(w.calls.slice(0, 2), ["restore", "show"]);
});

test("premier plan : sans droit au focus (Windows), la barre des tâches clignote", () => {
    const w = fakeWindow({ canFocus: false });
    bringWindowToFront(w, { setTimer: () => {} });
    assert.ok(w.calls.includes("flash:true"));
    const ok = fakeWindow({ canFocus: true });
    bringWindowToFront(ok, { setTimer: () => {} });
    assert.ok(!ok.calls.includes("flash:true"));
});

test("premier plan : une fenêtre déjà « toujours au-dessus » n'est jamais modifiée (choix de l'utilisateur respecté)", () => {
    const timers = []; const w = fakeWindow({ onTop: true });
    bringWindowToFront(w, { setTimer: (fn) => timers.push(fn) });
    timers.forEach((fn) => fn());
    assert.ok(!w.calls.some((c) => c.startsWith("onTop:")));
    assert.equal(w.st.onTop, true);
});

test("premier plan : fenêtre détruite → aucun appel, aucune erreur (y compris pendant le délai)", () => {
    assert.equal(bringWindowToFront(fakeWindow({ destroyed: true }), { setTimer: () => {} }), false);
    assert.equal(bringWindowToFront(null), false);
    const timers = []; const w = fakeWindow();
    bringWindowToFront(w, { setTimer: (fn) => timers.push(fn) });
    w.st.destroyed = true;
    assert.doesNotThrow(() => timers.forEach((fn) => fn()));
});

/* ======================= Reprise du téléchargement entre deux « Réessayer » ======================= */
/** Serveur versionné : ETag / Last-Modified, If-Range, panne (état « healthy:false ») puis rétablissement. */
function createVersionedFileServer({ data, etag = '"v1"', lastModified = null } = {}) {
    const state = { payload: data, etag, lastModified, healthy: true };
    const log = [];
    const server = http.createServer((req, res) => {
        const range = /bytes=(\d+)-/.exec(req.headers.range || "");
        const ifRange = req.headers["if-range"] || null;
        log.push({ url: req.url, range: req.headers.range || null, ifRange });
        const current = state.etag || state.lastModified;
        const rangeOk = range && (!ifRange || ifRange === current);
        const start = rangeOk ? Number(range[1]) : 0;
        const body = state.payload.subarray(start);
        const headers = { "Content-Length": body.length };
        if (state.etag) headers.ETag = state.etag;
        if (state.lastModified) headers["Last-Modified"] = state.lastModified;
        if (rangeOk) res.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${state.payload.length - 1}/${state.payload.length}` });
        else res.writeHead(200, headers);
        if (!state.healthy) { res.write(body.subarray(0, Math.floor(body.length / 2))); return setTimeout(() => res.destroy(), 30); }
        res.end(body);
    });
    return { state, log, listen: () => new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port))), close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}
const KEEP = { retries: 0, keepPartialOnFailure: true, transport: http, retryDelayMs: 1 };

test("reprise entre deux essais : le partiel est CONSERVÉ après un échec puis repris (Range + If-Range), fichier identique", async () => {
    const srv = createVersionedFileServer({ data: payload }); srv.state.healthy = false; const port = await srv.listen();
    const dir = tmp(), dest = path.join(dir, "Setup.exe"), url = `http://127.0.0.1:${port}/f`;
    await assert.rejects(downloadFile({ urls: url, destination: dest, ...KEEP }), (e) => e.code === "OLLAMA_DOWNLOAD_FAILED");
    const kept = fs.statSync(dest + ".part").size;
    assert.ok(kept > 0 && kept < payload.length, "un partiel doit subsister");
    assert.ok(fs.existsSync(dest + ".part.meta"));
    srv.state.healthy = true;
    await downloadFile({ urls: url, destination: dest, ...KEEP });
    await srv.close();
    assert.equal(srv.log[1].range, `bytes=${kept}-`);
    assert.equal(srv.log[1].ifRange, '"v1"', "la reprise doit être conditionnée à la version du fichier");
    assert.equal(sha(fs.readFileSync(dest)), sha(payload));
    assert.ok(!fs.existsSync(dest + ".part") && !fs.existsSync(dest + ".part.meta"));
});

test("reprise : une NOUVELLE VERSION publiée entre deux essais (ETag différent) → on repart de zéro, jamais de mélange", async () => {
    const newer = crypto.randomBytes(payload.length);
    const srv = createVersionedFileServer({ data: payload }); srv.state.healthy = false; const port = await srv.listen();
    const dir = tmp(), dest = path.join(dir, "Setup.exe"), url = `http://127.0.0.1:${port}/f`;
    await assert.rejects(downloadFile({ urls: url, destination: dest, ...KEEP }));
    srv.state.payload = newer; srv.state.etag = '"v2"'; srv.state.healthy = true;
    await downloadFile({ urls: url, destination: dest, ...KEEP });
    await srv.close();
    assert.equal(sha(fs.readFileSync(dest)), sha(newer), "le fichier final doit être la nouvelle version, sans octets de l'ancienne");
});

test("reprise : sans validateur distant (ni ETag ni Last-Modified), un partiel ancien n'est JAMAIS réutilisé", async () => {
    const srv = createVersionedFileServer({ data: payload, etag: null }); srv.state.healthy = false; const port = await srv.listen();
    const dir = tmp(), dest = path.join(dir, "Setup.exe"), url = `http://127.0.0.1:${port}/f`;
    await assert.rejects(downloadFile({ urls: url, destination: dest, ...KEEP }));
    srv.state.healthy = true;
    await downloadFile({ urls: url, destination: dest, ...KEEP });
    await srv.close();
    assert.equal(srv.log[1].range, null, "pas de reprise sans moyen de vérifier la version");
    assert.equal(sha(fs.readFileSync(dest)), sha(payload));
});

test("reprise : Last-Modified sert de validateur à défaut d'ETag", async () => {
    const lm = "Wed, 21 Oct 2026 07:28:00 GMT";
    const srv = createVersionedFileServer({ data: payload, etag: null, lastModified: lm }); srv.state.healthy = false; const port = await srv.listen();
    const dir = tmp(), dest = path.join(dir, "Setup.exe"), url = `http://127.0.0.1:${port}/f`;
    await assert.rejects(downloadFile({ urls: url, destination: dest, ...KEEP }));
    srv.state.healthy = true;
    await downloadFile({ urls: url, destination: dest, ...KEEP });
    await srv.close();
    assert.equal(srv.log[1].ifRange, lm);
    assert.equal(sha(fs.readFileSync(dest)), sha(payload));
});

test("reprise : un partiel trop ancien est ignoré", async () => {
    const srv = createVersionedFileServer({ data: payload }); srv.state.healthy = false; const port = await srv.listen();
    const dir = tmp(), dest = path.join(dir, "Setup.exe"), url = `http://127.0.0.1:${port}/f`;
    await assert.rejects(downloadFile({ urls: url, destination: dest, ...KEEP }));
    const old = new Date(Date.now() - 5 * 24 * 3600 * 1000);
    fs.utimesSync(dest + ".part", old, old);
    srv.state.healthy = true;
    await downloadFile({ urls: url, destination: dest, ...KEEP });
    await srv.close();
    assert.equal(srv.log[1].range, null);
    assert.equal(sha(fs.readFileSync(dest)), sha(payload));
});

test("reprise : un partiel provenant d'une AUTRE URL est ignoré", async () => {
    const srv = createVersionedFileServer({ data: payload }); srv.state.healthy = false; const port = await srv.listen();
    const dir = tmp(), dest = path.join(dir, "Setup.exe");
    await assert.rejects(downloadFile({ urls: `http://127.0.0.1:${port}/a`, destination: dest, ...KEEP }));
    srv.state.healthy = true;
    await downloadFile({ urls: `http://127.0.0.1:${port}/b`, destination: dest, ...KEEP });
    await srv.close();
    assert.equal(srv.log[1].range, null);
    assert.equal(sha(fs.readFileSync(dest)), sha(payload));
});

test("annulation avec conservation : le partiel est gardé et repris ensuite ; sans conservation il est supprimé", async () => {
    const srv = createVersionedFileServer({ data: payload }); const port = await srv.listen();
    const dir = tmp(), dest = path.join(dir, "Setup.exe"), url = `http://127.0.0.1:${port}/f`;
    srv.state.healthy = false;
    const ac = new AbortController();
    await assert.rejects(downloadFile({ urls: url, destination: dest, ...KEEP, signal: ac.signal, onProgress: () => ac.abort() }), (e) => e.code === "OLLAMA_ABORTED");
    assert.ok(fs.existsSync(dest + ".part"), "annulation = pause : le partiel est conservé");
    const ac2 = new AbortController();
    await assert.rejects(downloadFile({ urls: url, destination: path.join(dir, "Autre.exe"), transport: http, retries: 0, signal: ac2.signal, onProgress: () => ac2.abort() }), (e) => e.code === "OLLAMA_ABORTED");
    assert.ok(!fs.existsSync(path.join(dir, "Autre.exe.part")), "comportement par défaut inchangé : rien ne reste");
    srv.state.healthy = true;
    await downloadFile({ urls: url, destination: dest, ...KEEP });
    await srv.close();
    assert.equal(sha(fs.readFileSync(dest)), sha(payload));
});

test("installation Windows : après un échec réseau, « Réessayer » REPREND le téléchargement ; dossiers nettoyés à la fin", async () => {
    const srv = createVersionedFileServer({ data: payload }); srv.state.healthy = false; const port = await srv.listen();
    const calls = [], dir = tmp();
    const svc = installService({ powershell: psReturns(OK_SIG), calls });
    const base = { tmpDir: dir, transport: http, urls: [`http://127.0.0.1:${port}/f`], downloadOptions: { retries: 0 } };
    await assert.rejects(svc.installOllamaWindows(base), (e) => e.code === "OLLAMA_DOWNLOAD_FAILED");
    const left = fs.readdirSync(dir);
    assert.deepEqual(left, ["hare-ollama-download"], "seul le dossier du partiel subsiste (le dossier privé est supprimé)");
    assert.ok(fs.existsSync(path.join(dir, "hare-ollama-download", "OllamaSetup.exe.part")));
    assert.equal(calls.length, 0, "rien n'a été exécuté");
    srv.state.healthy = true;
    await svc.installOllamaWindows(base);
    await srv.close();
    assert.match(srv.log[1].range, /^bytes=\d+-$/, "la 2e tentative reprend");
    assert.equal(calls.filter((c) => !/powershell\.exe$/i.test(c.file)).length, 1, "installeur exécuté une seule fois");
    assert.deepEqual(fs.readdirSync(dir), [], "aucun résidu après une installation réussie");
});

test("installation Windows : signature invalide après une reprise → rien n'est exécuté et le fichier corrompu n'est JAMAIS réutilisé", async () => {
    const srv = createVersionedFileServer({ data: payload }); const port = await srv.listen();
    const calls = [], dir = tmp();
    const svc = installService({ powershell: psReturns({ Status: "HashMismatch", StatusMessage: "altered", Publisher: "Ollama Inc." }), calls });
    const base = { tmpDir: dir, transport: http, urls: [`http://127.0.0.1:${port}/f`], downloadOptions: { retries: 0 } };
    await assert.rejects(svc.installOllamaWindows(base), (e) => e.code === "OLLAMA_SIGNATURE_INVALID");
    assert.deepEqual(fs.readdirSync(dir), [], "ni partiel ni installeur ne subsistent");
    await assert.rejects(svc.installOllamaWindows(base));
    await srv.close();
    assert.equal(srv.log[1].range, null, "le second essai repart de zéro");
    assert.equal(calls.filter((c) => !/powershell\.exe$/i.test(c.file)).length, 0, "l'installeur n'est jamais exécuté");
});
