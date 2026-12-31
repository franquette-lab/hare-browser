"use strict";
/**
 * ollama-service.js
 * Détection, démarrage, installation assistée et préparation du modèle pour Ollama.
 * Aucune dépendance à Electron : testable avec `node --test tests/`.
 *
 * Faits issus des sources officielles d'Ollama (ollama/ollama, app/ollama.iss et app/server) :
 *  - l'installeur Windows s'installe sans droits admin dans %LOCALAPPDATA%\Programs\Ollama,
 *    écrit une clé de désinstallation Inno (AppId ci-dessous) et lance lui-même « ollama app.exe »
 *    à la fin, même en mode silencieux ;
 *  - « ollama app.exe » est mono-instance et supervise son propre « ollama serve » ; si ce serveur
 *    échoue (port déjà pris), il TUE les autres « ollama serve » : Hare ne doit donc jamais lancer
 *    un second serveur à côté ;
 *  - le CLI officiel démarre le serveur sous Windows avec « ollama app.exe --hide --fast-startup ».
 */

const nodeFs = require("fs");
const nodePath = require("path");
const nodeHttp = require("http");
const nodeOs = require("os");
const childProcess = require("child_process");

const DEFAULT_PORT = 11434;
const INNO_APP_ID = "{44E83376-CE68-45EB-8FC1-393500EB558C}";
const WINDOWS_INSTALLER_URLS = Object.freeze([
    "https://github.com/ollama/ollama/releases/latest/download/OllamaSetup.exe",
    "https://ollama.com/download/OllamaSetup.exe"
]);
const GB = 1024 * 1024 * 1024;

// Éditeur attendu : relevé sur le certificat réel de OllamaSetup.exe (EV DigiCert, « Ollama Inc. », Toronto).
const EXPECTED_PUBLISHER = "Ollama Inc.";
// Script PowerShell (Windows 10/11, PowerShell 5.1). Le chemin est transmis par variable d'environnement :
// aucune interpolation de chaîne, donc aucun problème d'apostrophes ou d'espaces dans le profil utilisateur.
const SIGNATURE_SCRIPT = [
    "$ErrorActionPreference='Stop'",
    "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8",
    "$s=Get-AuthenticodeSignature -LiteralPath $env:HARE_VERIFY_PATH",
    "$c=$s.SignerCertificate",
    "[pscustomobject]@{Status=[string]$s.Status;StatusMessage=[string]$s.StatusMessage;" +
        "Publisher=$(if($c){$c.GetNameInfo([System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName,$false)}else{''});" +
        "Subject=$(if($c){[string]$c.Subject}else{''});Thumbprint=$(if($c){[string]$c.Thumbprint}else{''})}|ConvertTo-Json -Compress"
].join(";");

function makeError(message, code, extra = {}) {
    const error = new Error(message);
    error.code = code;
    return Object.assign(error, extra);
}

function throwIfAborted(signal) {
    if (signal && signal.aborted) {
        throw makeError("Annulé par l'utilisateur", "OLLAMA_ABORTED");
    }
}

/** Adresse que Hare interroge : respecte OLLAMA_HOST comme le fait le client officiel. */
function resolveBaseUrl(env = process.env) {
    const fallback = `http://127.0.0.1:${DEFAULT_PORT}`;
    const raw = String(env.OLLAMA_HOST || "").trim();
    if (!raw || /^https:/i.test(raw)) return fallback;
    const value = raw.replace(/^http:\/\//i, "").replace(/\/.*$/, "");
    const match = value.match(/^([^:\[\]]*)(?::(\d{1,5}))?$/);
    if (!match) return fallback;
    let host = match[1];
    if (!host || host === "0.0.0.0" || host === "localhost") host = "127.0.0.1";
    return `http://${host}:${match[2] ? Number(match[2]) : DEFAULT_PORT}`;
}

function expandEnv(value, env) {
    return String(value || "").replace(/%([^%]+)%/g, (all, name) => {
        const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
        return key ? env[key] : all;
    });
}

function extractErrorMessage(text) {
    try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed.error === "string") return parsed.error;
    } catch { /* pas du JSON */ }
    return String(text || "").slice(0, 300);
}

/** Classe un message d'erreur de /api/pull (formats non garantis : heuristique). */
function classifyPullError(message) {
    const text = String(message || "");
    if (/no space left|not enough space|disk full|ENOSPC|espace/i.test(text)) return "disk";
    if (/no such host|dial tcp|i\/o timeout|timeout|connection (refused|reset)|EOF|unreachable|TLS|certificate|max retries|network/i.test(text)) return "network";
    return "other";
}

/* ------------------------------------------------------------------ */
/* Téléchargement de fichier avec reprise (Range), sources de secours   */
/* ------------------------------------------------------------------ */

function readResumeMeta(fs, metaPath) {
    try { return JSON.parse(fs.readFileSync(metaPath, "utf8")); } catch { return null; }
}

function downloadAttempt({ url, part, metaPath, transport, onProgress, signal, fs, idleMs }) {
    return new Promise((resolve, reject) => {
        let existing = 0;
        try { existing = fs.statSync(part).size; } catch { /* pas de reprise */ }
        const previous = existing > 0 ? readResumeMeta(fs, metaPath) : null;
        const headers = {};
        if (existing > 0) {
            headers.Range = `bytes=${existing}-`;
            // If-Range : si le fichier distant a changé (nouvelle version), le serveur renvoie le fichier COMPLET (200)
            // et on repart de zéro : jamais deux versions mélangées dans un même installateur.
            if (previous && previous.validator) headers["If-Range"] = previous.validator;
        }
        let settled = false;
        let file = null;
        let req = null;
        let idleTimer = null;

        const onAbort = () => done(makeError("Annulé par l'utilisateur", "OLLAMA_ABORTED"));
        const done = (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(idleTimer);
            if (signal) signal.removeEventListener("abort", onAbort);
            if (!error) return resolve();
            try { req && req.destroy(); } catch { /* ignore */ }
            if (file && !file.closed) {
                // On attend la fermeture RÉELLE du fichier avant de rejeter (donc avant tout nettoyage) :
                // sinon une ouverture encore en cours (disque lent, antivirus) recrée le .part après sa suppression.
                const fallback = setTimeout(() => reject(error), 5000);
                if (fallback.unref) fallback.unref();
                file.once("close", () => { clearTimeout(fallback); reject(error); });
                try { file.destroy(); } catch { clearTimeout(fallback); reject(error); }
            } else {
                reject(error);
            }
        };
        const armIdle = () => {
            clearTimeout(idleTimer);
            idleTimer = setTimeout(() => done(makeError("Aucune donnée reçue (réseau coupé ?)", "OLLAMA_DOWNLOAD_INTERRUPTED")), idleMs);
        };

        if (signal) {
            if (signal.aborted) return onAbort();
            signal.addEventListener("abort", onAbort, { once: true });
        }

        req = transport.get(url, { headers, maxRedirects: 10 }, (res) => {
            if (res.statusCode === 416) {
                res.resume();
                try { fs.rmSync(part, { force: true }); } catch { /* ignore */ }
                return done(makeError("Reprise impossible, nouvel essai depuis le début", "OLLAMA_DOWNLOAD_INTERRUPTED"));
            }
            if (res.statusCode !== 200 && res.statusCode !== 206) {
                res.resume();
                const status = res.statusCode;
                return done(makeError(`HTTP ${status}`, "OLLAMA_DOWNLOAD_HTTP", {
                    fatal: status >= 400 && status < 500 && status !== 408 && status !== 429
                }));
            }
            let offset = 0;
            let total = 0;
            if (res.statusCode === 206) {
                const m = /bytes (\d+)-\d+\/(\d+|\*)/.exec(res.headers["content-range"] || "");
                offset = m ? Number(m[1]) : existing;
                total = m && m[2] !== "*" ? Number(m[2]) : 0;
            } else {
                total = Number(res.headers["content-length"] || 0); // 200 : on repart de zéro
            }
            if (res.statusCode === 206 && previous && previous.total && total && previous.total !== total) {
                res.resume();
                try { fs.rmSync(part, { force: true }); fs.rmSync(metaPath, { force: true }); } catch { /* ignore */ }
                return done(makeError("Le fichier distant a changé, nouvel essai depuis le début", "OLLAMA_DOWNLOAD_INTERRUPTED"));
            }
            try {
                fs.writeFileSync(metaPath, JSON.stringify({
                    url, total, validator: res.headers.etag || res.headers["last-modified"] || null, savedAt: Date.now()
                }));
            } catch { /* la reprise entre deux sessions sera simplement désactivée */ }
            let received = offset;
            file = fs.createWriteStream(part, { flags: res.statusCode === 206 ? "a" : "w" });
            armIdle();
            res.on("data", (chunk) => {
                received += chunk.length;
                armIdle();
                if (onProgress) onProgress({ receivedBytes: received, totalBytes: total });
            });
            res.on("error", (e) => done(makeError(`Connexion interrompue (${e.message})`, "OLLAMA_DOWNLOAD_INTERRUPTED")));
            res.on("close", () => {
                if (!res.complete) done(makeError("Connexion interrompue", "OLLAMA_DOWNLOAD_INTERRUPTED"));
            });
            file.on("error", (e) => done(makeError(`Écriture impossible : ${e.message}`, "OLLAMA_DOWNLOAD_DISK", { fatal: true })));
            file.on("finish", () => {
                if (total && received < total) {
                    return done(makeError("Connexion interrompue", "OLLAMA_DOWNLOAD_INTERRUPTED"));
                }
                done(null);
            });
            res.pipe(file);
        });
        req.on("error", (e) => done(makeError(`Réseau : ${e.message}`, "OLLAMA_DOWNLOAD_NETWORK")));
    });
}

/**
 * Télécharge `urls` (sources de secours dans l'ordre) vers `destination`, avec reprise (Range), nouvelles tentatives
 * et annulation. Par défaut, le fichier partiel (.part) est supprimé en cas d'échec ou d'annulation.
 * Avec `keepPartialOnFailure`, il est CONSERVÉ pour qu'un « Réessayer » reprenne là où le téléchargement s'est arrêté,
 * mais seulement si l'URL, le validateur distant (ETag / Last-Modified) et l'âge (maxPartialAgeMs) concordent.
 */
async function downloadFile({
    urls, destination, transport, onProgress, signal,
    retries = 3, retryDelayMs = 1500, idleMs = 60000,
    partPath = null, keepPartialOnFailure = false, maxPartialAgeMs = 3 * 24 * 3600 * 1000,
    fs = nodeFs, sleep = (ms) => new Promise((r) => setTimeout(r, ms))
}) {
    const list = Array.isArray(urls) ? urls : [urls];
    const part = partPath || `${destination}.part`;
    const metaPath = `${part}.meta`;
    const cleanup = () => {
        try { fs.rmSync(part, { force: true }); } catch { /* ignore */ }
        try { fs.rmSync(metaPath, { force: true }); } catch { /* ignore */ }
    };
    // Un partiel existant n'est repris que s'il est sûr de le faire ; sinon on repart de zéro.
    const discardUnusablePartial = (url) => {
        let stat;
        try { stat = fs.statSync(part); } catch { return; }
        if (!keepPartialOnFailure) return cleanup();
        const meta = readResumeMeta(fs, metaPath);
        const fresh = Date.now() - stat.mtimeMs < maxPartialAgeMs;
        if (!(meta && meta.url === url && meta.validator && fresh)) cleanup();
    };
    let lastError = null;

    for (const url of list) {
        discardUnusablePartial(url);
        for (let attempt = 0; attempt <= retries; attempt++) {
            throwIfAborted(signal);
            try {
                await downloadAttempt({ url, part, metaPath, transport, onProgress, signal, fs, idleMs });
                try { fs.rmSync(destination, { force: true }); } catch { /* ignore */ }
                fs.renameSync(part, destination);
                try { fs.rmSync(metaPath, { force: true }); } catch { /* ignore */ }
                return { url };
            } catch (error) {
                lastError = error;
                if (error.code === "OLLAMA_ABORTED") {
                    if (!keepPartialOnFailure) cleanup();
                    throw error;
                }
                if (error.fatal) break;
                if (attempt < retries) await sleep(retryDelayMs * (attempt + 1));
            }
        }
    }
    if (!keepPartialOnFailure) cleanup();
    throw makeError(`Téléchargement impossible : ${lastError ? lastError.message : "inconnu"}`, "OLLAMA_DOWNLOAD_FAILED", { cause: lastError });
}

async function assertFreeSpace(dir, bytes, fs = nodeFs) {
    if (!fs.promises || typeof fs.promises.statfs !== "function") return;
    let stats;
    try { stats = await fs.promises.statfs(dir); } catch { return; }
    const free = Number(stats.bavail) * Number(stats.bsize);
    if (Number.isFinite(free) && free < bytes) {
        throw makeError(
            `Espace disque insuffisant dans ${dir} : ${(free / GB).toFixed(1)} Go libres, ${(bytes / GB).toFixed(1)} Go nécessaires.`,
            "OLLAMA_DISK_SPACE"
        );
    }
}

/* ------------------------------------------------------------------ */
/* Service                                                              */
/* ------------------------------------------------------------------ */

function createOllamaService(options = {}) {
    const platform = options.platform || process.platform;
    const env = options.env || process.env;
    const fs = options.fs || nodeFs;
    const path = options.path || (platform === "win32" ? nodePath.win32 : nodePath.posix);
    const http = options.http || nodeHttp;
    const spawn = options.spawn || childProcess.spawn;
    const execFile = options.execFile || childProcess.execFile;
    const homedir = options.homedir || nodeOs.homedir();
    const baseUrl = options.baseUrl || resolveBaseUrl(env);
    const sleep = options.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    const log = options.log || (() => {});
    const getUserDataPath = typeof options.userDataPath === "function"
        ? options.userDataPath
        : () => options.userDataPath || nodeOs.tmpdir();
    const T = {
        probe: 2500,
        startup: 60000,
        postInstallGrace: platform === "win32" ? 45000 : 0,
        stoppedGrace: 3000,
        poll: 500,
        loadModel: 300000,
        pullRetryDelay: 2000,
        ...(options.timeouts || {})
    };

    let startupPromise = null;
    const readyPromises = new Map();

    function isFile(p) {
        try { return fs.statSync(p).isFile(); } catch { return false; }
    }

    /* ---------- HTTP ---------- */

    function requestJson({ method = "GET", route, payload = null, timeoutMs = 10000, signal = null }) {
        return new Promise((resolve, reject) => {
            const url = new URL(route, baseUrl);
            const body = payload === null ? null : JSON.stringify(payload);
            const headers = { Accept: "application/json" };
            if (body !== null) {
                headers["Content-Type"] = "application/json";
                headers["Content-Length"] = Buffer.byteLength(body);
            }
            let finished = false;
            let timer = null;
            const onAbort = () => req.destroy(makeError("Annulé par l'utilisateur", "OLLAMA_ABORTED"));
            const finish = (error, value) => {
                if (finished) return;
                finished = true;
                clearTimeout(timer);
                if (signal) signal.removeEventListener("abort", onAbort);
                if (error) reject(error); else resolve(value);
            };
            const req = http.request({
                hostname: url.hostname, port: Number(url.port || 80), path: url.pathname + url.search,
                method, headers, agent: false
            }, (res) => {
                let text = "";
                res.setEncoding("utf8");
                res.on("data", (c) => { text += c; });
                res.on("error", finish);
                res.on("end", () => {
                    if (res.statusCode < 200 || res.statusCode >= 300) {
                        const message = extractErrorMessage(text);
                        return finish(makeError(`HTTP ${res.statusCode} : ${message}`, "OLLAMA_HTTP", {
                            statusCode: res.statusCode, ollamaMessage: message
                        }));
                    }
                    try { finish(null, text ? JSON.parse(text) : {}); }
                    catch (e) { finish(makeError(`Réponse JSON invalide : ${e.message}`, "OLLAMA_BAD_JSON")); }
                });
            });
            timer = setTimeout(() => req.destroy(makeError(`Délai dépassé (${Math.round(timeoutMs / 1000)} s)`, "OLLAMA_TIMEOUT")), timeoutMs);
            req.on("error", finish);
            if (signal) {
                if (signal.aborted) return onAbort();
                signal.addEventListener("abort", onAbort, { once: true });
            }
            if (body !== null) req.write(body);
            req.end();
        });
    }

    /** Répond-il comme Ollama ? `occupied` = quelque chose d'AUTRE écoute sur ce port. */
    async function probe(timeoutMs = T.probe) {
        let occupied = false;
        for (const route of ["/api/version", "/api/tags"]) {
            try {
                const body = await requestJson({ route, timeoutMs });
                if (route === "/api/version" && body && typeof body.version === "string") return { up: true, occupied: false, version: body.version };
                if (route === "/api/tags" && body && Array.isArray(body.models)) return { up: true, occupied: false, version: null };
                occupied = true;
            } catch (error) {
                if (error.statusCode) occupied = true;
            }
        }
        return { up: false, occupied };
    }

    /* ---------- Détection ---------- */

    function regQuery(key, name) {
        return new Promise((resolve) => {
            const reg = path.join(env.SystemRoot || env.windir || "C:\\Windows", "System32", "reg.exe");
            try {
                execFile(reg, ["query", key, "/v", name], { windowsHide: true, timeout: 5000 }, (error, stdout) => {
                    if (error) return resolve(null);
                    const m = String(stdout).match(new RegExp(`^\\s*${name}\\s+REG_\\w+\\s+(.*?)\\s*$`, "mi"));
                    resolve(m ? m[1] : null);
                });
            } catch { resolve(null); }
        });
    }

    function splitPath(value) {
        return String(value || "").split(path.delimiter).map((s) => s.trim().replace(/^"|"$/g, "")).filter(Boolean);
    }

    /** Trouve ollama(.exe) même hors du PATH du processus courant (qui n'est pas mis à jour après installation). */
    async function findExecutable() {
        const exeName = platform === "win32" ? "ollama.exe" : "ollama";
        const check = (dir, source) => {
            if (!dir) return null;
            const candidate = path.join(dir, exeName);
            return isFile(candidate) ? { path: candidate, source } : null;
        };
        let found = null;
        if (platform === "win32") {
            if ((found = check(env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs", "Ollama"), "default-install"))) return found;
            const location = await regQuery(`HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${INNO_APP_ID}_is1`, "InstallLocation");
            if ((found = check(location, "registry"))) return found;
            if ((found = check(env.ProgramFiles && path.join(env.ProgramFiles, "Ollama"), "program-files"))) return found;
            const userPath = await regQuery("HKCU\\Environment", "Path");
            for (const dir of splitPath(expandEnv(userPath, env))) {
                if ((found = check(dir, "user-path"))) return found;
            }
        } else {
            for (const dir of ["/usr/local/bin", "/usr/bin", "/snap/bin", path.join(homedir, ".local", "bin")]) {
                if ((found = check(dir, "default-install"))) return found;
            }
        }
        for (const dir of splitPath(env.PATH || env.Path)) {
            if ((found = check(dir, "path"))) return found;
        }
        return null;
    }

    /** running | installed-stopped | absent (+ port-conflict si un autre service occupe le port). */
    async function detect() {
        const p = await probe();
        if (p.up) return { state: "running", version: p.version, exePath: null, occupied: false };
        const exe = await findExecutable();
        return { state: exe ? "installed-stopped" : "absent", exePath: exe ? exe.path : null, source: exe ? exe.source : null, occupied: p.occupied };
    }

    /* ---------- Démarrage (jamais deux serveurs) ---------- */

    async function waitForServer(timeoutMs, getEarlyFailure = null) {
        const started = Date.now();
        for (;;) {
            if ((await probe()).up) return true;
            const early = getEarlyFailure ? getEarlyFailure() : null;
            if (early) throw early;
            if (Date.now() - started >= timeoutMs) return false;
            await sleep(T.poll);
        }
    }

    async function startServer(exePath) {
        const dir = path.dirname(exePath);
        const appExe = platform === "win32" ? path.join(dir, "ollama app.exe") : null;
        const serveLog = path.join(getUserDataPath(), "ollama-serve.log");
        let earlyExit = null;
        let child;
        let logFd = null;
        try {
            if (appExe && isFile(appExe)) {
                // Méthode officielle Windows : application mono-instance qui supervise son serveur.
                log("démarrage via ollama app.exe", { appExe });
                child = spawn(appExe, ["--hide", "--fast-startup"], { detached: true, windowsHide: true, stdio: "ignore", env });
            } else {
                try { logFd = fs.openSync(serveLog, "a"); } catch { logFd = null; }
                log("démarrage via ollama serve", { exePath });
                child = spawn(exePath, ["serve"], {
                    detached: true, windowsHide: true, env,
                    stdio: ["ignore", logFd === null ? "ignore" : logFd, logFd === null ? "ignore" : logFd]
                });
                child.once("exit", (code, signal) => {
                    earlyExit = makeError(
                        `ollama serve s'est arrêté prématurément (code ${code === null || code === undefined ? signal : code}). Détails : ${serveLog}`,
                        "OLLAMA_SERVE_EXITED"
                    );
                    log("ollama serve terminé", { code, signal });
                });
            }
            await new Promise((resolve, reject) => {
                child.once("spawn", resolve);
                child.once("error", reject);
            });
        } finally {
            if (logFd !== null) { try { fs.closeSync(logFd); } catch { /* ignore */ } }
        }
        if (typeof child.unref === "function") child.unref();
        const up = await waitForServer(T.startup, () => earlyExit);
        if (!up) {
            throw makeError(
                `Ollama ne répond pas sur ${baseUrl} après ${Math.round(T.startup / 1000)} s. Détails : ${serveLog}`,
                "OLLAMA_START_TIMEOUT"
            );
        }
        log("serveur prêt");
    }

    /**
     * Garantit qu'un serveur Ollama répond. hooks : { confirmInstall(), install({signal}), onState(s), signal, model }
     * Retourne { ok:true } ou { ok:false, reason:"install-declined"|"absent" } ; lève en cas d'échec.
     */
    function ensureRunning(hooks = {}) {
        if (startupPromise) return startupPromise;
        const emit = (state, extra = {}) => {
            if (hooks.onState) hooks.onState({ state, endpoint: baseUrl, model: hooks.model, ...extra });
        };
        const run = (async () => {
            const detected = await detect();
            if (detected.state === "running") return { ok: true, state: "running" };
            if (detected.occupied) {
                throw makeError(`Un autre service occupe déjà ${baseUrl} : Ollama ne peut pas démarrer sur ce port.`, "OLLAMA_PORT_CONFLICT");
            }

            if (detected.state === "absent") {
                if (!hooks.install || !hooks.confirmInstall) return { ok: false, reason: "absent" };
                if (!(await hooks.confirmInstall())) return { ok: false, reason: "install-declined" };
                throwIfAborted(hooks.signal);
                emit("installing");
                try {
                    await hooks.install({ signal: hooks.signal });
                } catch (error) {
                    if (error.code === "OLLAMA_ABORTED" || /^OLLAMA_SIGNATURE_/.test(error.code || "")) throw error;
                    throw makeError(`Ollama installation failed: ${error.message}`, "OLLAMA_INSTALL_FAILED", { cause: error });
                }
                emit("starting");
                // L'installeur officiel lance déjà « ollama app.exe » : on lui laisse la priorité (aucun second serveur).
                if (await waitForServer(T.postInstallGrace)) return { ok: true, state: "running" };
                const installed = await findExecutable();
                if (!installed) {
                    throw makeError("Ollama a été installé mais son exécutable est introuvable.", "OLLAMA_INSTALL_NOT_DETECTED");
                }
                await startServer(installed.path);
                return { ok: true, state: "running" };
            }

            emit("starting");
            // Le superviseur officiel peut être en train de relancer son serveur : bref délai avant d'agir.
            if (await waitForServer(T.stoppedGrace)) return { ok: true, state: "running" };
            await startServer(detected.exePath);
            return { ok: true, state: "running" };
        })();
        startupPromise = run;
        const clear = () => { if (startupPromise === run) startupPromise = null; };
        run.then(clear, clear);
        return run;
    }

    /* ---------- Modèle ---------- */

    function normalizeModelName(name) {
        const text = String(name || "").trim().toLowerCase();
        return text && !text.includes(":") ? `${text}:latest` : text;
    }
    const sameModel = (a, b) => normalizeModelName(a) === normalizeModelName(b);

    async function inspectStatus(model) {
        const base = { endpoint: baseUrl, model, checkedAt: new Date().toISOString() };
        const p = await probe();
        if (!p.up) {
            if (p.occupied) return { ...base, state: "port-conflict", installed: false, loaded: false };
            const exe = await findExecutable();
            return { ...base, state: exe ? "stopped" : "not-installed", installed: false, loaded: false };
        }
        try {
            const [tags, ps] = await Promise.all([
                requestJson({ route: "/api/tags", timeoutMs: 5000 }),
                requestJson({ route: "/api/ps", timeoutMs: 5000 }).catch(() => ({ models: [] }))
            ]);
            const installedNames = (tags.models || []).map((m) => m.name || m.model).filter(Boolean);
            const loadedNames = (ps.models || []).map((m) => m.name || m.model).filter(Boolean);
            const installed = installedNames.some((n) => sameModel(n, model));
            const loaded = loadedNames.some((n) => sameModel(n, model));
            return {
                ...base, state: loaded ? "ready" : installed ? "model-installed" : "model-missing",
                installed, loaded, models: installedNames, loadedModels: loadedNames
            };
        } catch (error) {
            return { ...base, state: "unavailable", installed: false, loaded: false, error: { message: error.message, code: error.code || null } };
        }
    }

    /** Téléchargement du modèle en flux (/api/pull) : progression réelle, annulable, reprenable. */
    function pullModelOnce(model, { onProgress, signal } = {}) {
        return new Promise((resolve, reject) => {
            const url = new URL("/api/pull", baseUrl);
            const body = JSON.stringify({ model, stream: true });
            const digests = new Map();
            let buffer = "";
            let success = false;
            let settled = false;
            let lastPercent = 0;

            const onAbort = () => req.destroy(makeError("Annulé par l'utilisateur", "OLLAMA_ABORTED"));
            const finish = (error) => {
                if (settled) return;
                settled = true;
                if (signal) signal.removeEventListener("abort", onAbort);
                if (error) { try { req.destroy(); } catch { /* ignore */ } reject(error); } else resolve({ ok: true });
            };
            const handleLine = (line) => {
                let msg;
                try { msg = JSON.parse(line); } catch { return; }
                if (msg.error) {
                    return finish(makeError(String(msg.error), "OLLAMA_PULL_FAILED", { kind: classifyPullError(msg.error) }));
                }
                if (msg.status === "success") success = true;
                if (msg.digest && Number(msg.total) > 0) {
                    digests.set(msg.digest, { total: Number(msg.total), completed: Number(msg.completed || 0) });
                }
                if (onProgress) {
                    let total = 0;
                    let completed = 0;
                    for (const d of digests.values()) { total += d.total; completed += d.completed; }
                    if (total > 0) lastPercent = Math.max(lastPercent, Math.min(100, (completed / total) * 100));
                    onProgress({ status: msg.status || "", percent: lastPercent, completed, total });
                }
            };
            const req = http.request({
                hostname: url.hostname, port: Number(url.port || 80), path: url.pathname, method: "POST", agent: false,
                headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }
            }, (res) => {
                if (res.statusCode !== 200) {
                    let text = "";
                    res.setEncoding("utf8");
                    res.on("data", (c) => { text += c; });
                    res.on("end", () => finish(makeError(`HTTP ${res.statusCode} : ${extractErrorMessage(text)}`, "OLLAMA_PULL_FAILED", {
                        statusCode: res.statusCode, kind: classifyPullError(text)
                    })));
                    return;
                }
                res.setEncoding("utf8");
                res.on("data", (chunk) => {
                    buffer += chunk;
                    let index;
                    while ((index = buffer.indexOf("\n")) >= 0) {
                        const line = buffer.slice(0, index).trim();
                        buffer = buffer.slice(index + 1);
                        if (line) handleLine(line);
                    }
                });
                res.on("end", () => {
                    if (buffer.trim()) handleLine(buffer.trim());
                    if (success) finish();
                    else finish(makeError("Téléchargement du modèle interrompu", "OLLAMA_PULL_INTERRUPTED", { kind: "network" }));
                });
                res.on("error", () => finish(makeError("Téléchargement du modèle interrompu", "OLLAMA_PULL_INTERRUPTED", { kind: "network" })));
                res.on("close", () => {
                    if (!res.complete) finish(makeError("Téléchargement du modèle interrompu", "OLLAMA_PULL_INTERRUPTED", { kind: "network" }));
                });
            });
            req.on("error", (error) => {
                if (error.code === "OLLAMA_ABORTED") return finish(error);
                finish(makeError(`Connexion à Ollama perdue : ${error.message}`, "OLLAMA_PULL_INTERRUPTED", { kind: "network" }));
            });
            if (signal) {
                if (signal.aborted) return onAbort();
                signal.addEventListener("abort", onAbort, { once: true });
            }
            req.write(body);
            req.end();
        });
    }

    async function pullModel(model, { onProgress, signal, retries = 3 } = {}) {
        for (let attempt = 0; ; attempt++) {
            throwIfAborted(signal);
            try {
                return await pullModelOnce(model, { onProgress, signal });
            } catch (error) {
                const retryable = error.code === "OLLAMA_PULL_INTERRUPTED" || (error.code === "OLLAMA_PULL_FAILED" && error.kind === "network");
                if (error.code === "OLLAMA_ABORTED" || !retryable || attempt >= retries) throw error;
                log("téléchargement du modèle interrompu, reprise", { attempt: attempt + 1, message: error.message });
                await sleep(T.pullRetryDelay * (attempt + 1)); // Ollama reprend là où il s'était arrêté
            }
        }
    }

    /** Charge le modèle en mémoire puis vérifie qu'il y est réellement. */
    async function loadModel(model, { timeoutMs = T.loadModel, numCtx = null, signal = null } = {}) {
        try {
            await requestJson({
                method: "POST", route: "/api/generate", timeoutMs, signal,
                payload: { model, prompt: "", stream: false, keep_alive: "5m", ...(numCtx ? { options: { num_ctx: numCtx } } : {}) }
            });
        } catch (error) {
            if (error.code === "OLLAMA_ABORTED") throw error;
            const message = error.ollamaMessage || error.message;
            if (error.statusCode === 404 || /not found/i.test(message)) throw makeError(message, "OLLAMA_MODEL_MISSING", { cause: error });
            if (/memory|requires more|insufficient/i.test(message)) throw makeError(message, "OLLAMA_MODEL_OUT_OF_MEMORY", { cause: error });
            if (error.code === "OLLAMA_TIMEOUT") {
                throw makeError(`Le chargement du modèle a dépassé ${Math.round(timeoutMs / 1000)} s`, "OLLAMA_MODEL_LOAD_TIMEOUT", { cause: error });
            }
            throw makeError(message, "OLLAMA_MODEL_LOAD_FAILED", { cause: error });
        }
        const status = await inspectStatus(model);
        if (status.state !== "ready") {
            throw makeError(`Le modèle ${model} n'apparaît pas comme chargé après son chargement.`, "OLLAMA_MODEL_NOT_LOADED");
        }
        return status;
    }

    /**
     * Parcours complet : serveur → modèle présent → modèle utilisable.
     * hooks : { confirmInstall, install, confirmPull(model), onState, onProgress, signal, numCtx }
     */
    function ensureReady(model, hooks = {}) {
        const key = normalizeModelName(model);
        if (readyPromises.has(key)) return readyPromises.get(key);
        const emit = (state, extra = {}) => {
            if (hooks.onState) hooks.onState({ state, endpoint: baseUrl, model, ...extra });
        };
        const run = (async () => {
            const running = await ensureRunning({ ...hooks, model });
            if (!running.ok) return running;

            let status = await inspectStatus(model);
            if (status.state === "port-conflict" || status.state === "unavailable") {
                throw makeError(status.error ? status.error.message : "Ollama ne répond pas correctement", "OLLAMA_UNAVAILABLE");
            }
            if (status.state === "model-missing") {
                if (!hooks.confirmPull || !(await hooks.confirmPull(model))) return { ok: false, reason: "pull-declined" };
                let lastEmit = 0;
                emit("downloading-model", { progress: { percent: 0 } });
                await pullModel(model, {
                    signal: hooks.signal,
                    onProgress: (p) => {
                        if (hooks.onProgress) hooks.onProgress({ phase: "model", cancellable: true, ...p });
                        const now = Date.now();
                        if (now - lastEmit >= 250) { lastEmit = now; emit("downloading-model", { progress: p }); }
                    }
                });
                status = await inspectStatus(model);
                if (!status.installed) {
                    throw makeError(`Le modèle ${model} est introuvable après son téléchargement.`, "OLLAMA_MODEL_MISSING");
                }
            }
            if (status.state !== "ready") {
                emit("loading");
                try {
                    await loadModel(model, { numCtx: hooks.numCtx, signal: hooks.signal });
                } catch (error) {
                    if (error.code !== "OLLAMA_ABORTED") emit("model-load-failed", { error: { message: error.message, code: error.code } });
                    throw error;
                }
            }
            emit("ready", { installed: true, loaded: true });
            return { ok: true, state: "ready" };
        })();
        readyPromises.set(key, run);
        const clear = () => { if (readyPromises.get(key) === run) readyPromises.delete(key); };
        run.then(clear, clear);
        return run;
    }

    /* ---------- Installation Windows ---------- */

    function runInstaller(installerPath, { timeoutMs = 15 * 60 * 1000 } = {}) {
        return new Promise((resolve, reject) => {
            execFile(installerPath, ["/VERYSILENT", "/NORESTART", "/SUPPRESSMSGBOXES"], { windowsHide: true, timeout: timeoutMs }, (error) => {
                if (!error) return resolve();
                if (error.killed) return reject(makeError(`L'installeur a dépassé ${Math.round(timeoutMs / 60000)} min`, "OLLAMA_INSTALLER_TIMEOUT"));
                reject(makeError(`L'installeur s'est terminé avec le code ${error.code}`, "OLLAMA_INSTALLER_EXIT", { exitCode: error.code }));
            });
        });
    }

    /**
     * Vérifie la signature Authenticode de l'installeur (validité + éditeur attendu) AVANT de l'exécuter.
     * Toute impossibilité de vérifier est traitée comme un échec : l'installeur n'est alors jamais lancé.
     */
    async function verifyInstallerSignature(installerPath, { expectedPublisher = EXPECTED_PUBLISHER, timeoutMs = 60000 } = {}) {
        const powershell = path.join(env.SystemRoot || env.windir || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
        let stdout;
        try {
            stdout = await new Promise((resolve, reject) => {
                execFile(powershell, ["-NoProfile", "-NonInteractive", "-Command", SIGNATURE_SCRIPT], {
                    windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024,
                    env: { ...env, HARE_VERIFY_PATH: installerPath }
                }, (error, out) => (error ? reject(error) : resolve(String(out))));
            });
        } catch (error) {
            throw makeError(`Vérification de la signature impossible : ${error.message}`, "OLLAMA_SIGNATURE_UNVERIFIABLE", { cause: error });
        }
        let info;
        try {
            const line = stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith("{")).pop();
            info = JSON.parse(line);
        } catch {
            throw makeError("Vérification de la signature impossible : réponse PowerShell illisible.", "OLLAMA_SIGNATURE_UNVERIFIABLE");
        }
        if (!info || info.Status !== "Valid") {
            throw makeError(
                `Signature de l'installeur invalide (${info && info.Status ? info.Status : "inconnue"}${info && info.StatusMessage ? " : " + info.StatusMessage : ""}).`,
                "OLLAMA_SIGNATURE_INVALID", { status: info && info.Status }
            );
        }
        if (String(info.Publisher || "").trim().toLowerCase() !== String(expectedPublisher).toLowerCase()) {
            throw makeError(
                `L'installeur est signé par « ${info.Publisher || "inconnu"} » et non par « ${expectedPublisher} ».`,
                "OLLAMA_SIGNATURE_PUBLISHER", { publisher: info.Publisher }
            );
        }
        log("signature de l'installeur vérifiée", { publisher: info.Publisher, thumbprint: info.Thumbprint });
        return { publisher: info.Publisher, thumbprint: info.Thumbprint };
    }

    async function installOllamaWindows({ tmpDir, transport, onProgress, signal, urls = WINDOWS_INSTALLER_URLS, expectedPublisher = EXPECTED_PUBLISHER, downloadOptions = {} }) {
        await assertFreeSpace(tmpDir, 2.5 * GB, fs);
        // Dossier temporaire privé et unique : l'installeur vérifié n'est pas exposé dans un dossier partagé.
        const workDir = fs.mkdtempSync(path.join(tmpDir, "hare-ollama-"));
        const installerPath = path.join(workDir, "OllamaSetup.exe");
        // Le téléchargement partiel vit dans un dossier STABLE : un « Réessayer » reprend là où il s'était arrêté.
        const partDir = path.join(tmpDir, "hare-ollama-download");
        fs.mkdirSync(partDir, { recursive: true });
        const stagedPath = path.join(partDir, "OllamaSetup.exe");
        try {
            await downloadFile({
                urls, destination: stagedPath, partPath: `${stagedPath}.part`, keepPartialOnFailure: true,
                transport, signal, fs, sleep, ...downloadOptions,
                onProgress: (p) => onProgress && onProgress({ phase: "download", cancellable: true, ...p })
            });
            // Fichier complet : déplacé dans un dossier privé et unique avant vérification de signature puis exécution.
            fs.renameSync(stagedPath, installerPath);
            throwIfAborted(signal);
            if (onProgress) onProgress({ phase: "verify", cancellable: false });
            await verifyInstallerSignature(installerPath, { expectedPublisher });
            if (onProgress) onProgress({ phase: "install", cancellable: false }); // non interruptible : évite une installation à moitié faite
            await runInstaller(installerPath);
        } finally {
            try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ }
            try { fs.rmSync(stagedPath, { force: true }); } catch { /* ignore */ }
            try { fs.rmdirSync(partDir); } catch { /* non vide : un partiel est conservé pour la reprise */ }
        }
    }

    return {
        baseUrl, requestJson, probe, findExecutable, detect, waitForServer, startServer,
        ensureRunning, ensureReady, inspectStatus, pullModel, loadModel, installOllamaWindows, runInstaller, verifyInstallerSignature
    };
}

/**
 * Ramène une fenêtre au premier plan sans « alwaysOnTop » permanent.
 * Contexte : l'installateur officiel d'Ollama lance « ollama app.exe » SANS l'argument « hidden » (même en mode
 * silencieux) : l'interface d'Ollama s'ouvre alors au-dessus de Hare. Windows interdit souvent à une application
 * d'arrière-plan de prendre le focus ; on place donc la fenêtre « toujours au-dessus » pendant un court instant
 * (elle passe devant les autres sans avoir besoin du focus), puis on restaure l'état d'origine.
 * `targetWindow` : tout objet de type BrowserWindow (testable avec une fausse fenêtre).
 */
function bringWindowToFront(targetWindow, { delayMs = 1500, setTimer = setTimeout } = {}) {
    if (!targetWindow || targetWindow.isDestroyed()) return false;
    if (targetWindow.isMinimized()) targetWindow.restore();
    if (!targetWindow.isVisible()) targetWindow.show();
    if (!targetWindow.isAlwaysOnTop()) {
        targetWindow.setAlwaysOnTop(true);
        setTimer(() => {
            if (!targetWindow.isDestroyed()) targetWindow.setAlwaysOnTop(false);
        }, delayMs);
    }
    targetWindow.moveTop();
    targetWindow.focus();
    if (!targetWindow.isFocused()) targetWindow.flashFrame(true); // à défaut de focus : clignotement dans la barre des tâches
    return true;
}

module.exports = {
    bringWindowToFront,
    createOllamaService, resolveBaseUrl, downloadFile, assertFreeSpace, classifyPullError,
    WINDOWS_INSTALLER_URLS, INNO_APP_ID, EXPECTED_PUBLISHER, SIGNATURE_SCRIPT
};
