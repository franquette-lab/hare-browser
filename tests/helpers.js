"use strict";
const http = require("http");
const { EventEmitter } = require("events");

/** Faux serveur Ollama (version, tags, ps, generate, pull en flux). */
function createMockOllama(initial = {}) {
    const state = {
        models: [...(initial.models || [])], loaded: [...(initial.loaded || [])],
        pullMode: initial.pullMode || "ok",       // ok | drop-first | drop-always | error-network | error-disk
        generateMode: initial.generateMode || "ok", // ok | oom | hang
        pullCalls: 0, generateCalls: 0, stepDelay: initial.stepDelay || 5
    };
    const sockets = new Set();
    const server = http.createServer((req, res) => {
        let body = "";
        req.on("data", (c) => { body += c; });
        req.on("end", () => {
            const json = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
            if (req.url === "/api/version") return json(200, { version: "0.0.0-test" });
            if (req.url === "/api/tags") return json(200, { models: state.models.map((name) => ({ name })) });
            if (req.url === "/api/ps") return json(200, { models: state.loaded.map((name) => ({ name })) });
            const payload = body ? JSON.parse(body) : {};
            if (req.url === "/api/generate") {
                state.generateCalls++;
                if (state.generateMode === "hang") return;
                if (state.generateMode === "oom") return json(500, { error: "model requires more system memory (8.0 GiB) than is available (2.1 GiB)" });
                if (!state.models.includes(payload.model)) return json(404, { error: `model '${payload.model}' not found` });
                if (!state.loaded.includes(payload.model)) state.loaded.push(payload.model);
                return json(200, { model: payload.model, done: true, done_reason: "load" });
            }
            if (req.url === "/api/pull") {
                state.pullCalls++;
                res.writeHead(200, { "Content-Type": "application/x-ndjson" });
                const send = (o) => res.write(JSON.stringify(o) + "\n");
                const D1 = "sha256:aaaa", D2 = "sha256:bbbb";
                const steps = [
                    () => send({ status: "pulling manifest" }),
                    () => send({ status: `pulling ${D1}`, digest: D1, total: 1000, completed: 0 }),
                    () => send({ status: `pulling ${D1}`, digest: D1, total: 1000, completed: 500 }),
                    () => {
                        if (state.pullMode === "drop-always" || (state.pullMode === "drop-first" && state.pullCalls === 1)) return "DROP";
                        if (state.pullMode === "error-network") { send({ error: 'pull model manifest: Get "https://registry.ollama.ai/v2/library/qwen2.5/manifests/1.5b": dial tcp: lookup registry.ollama.ai: no such host' }); return "END"; }
                        if (state.pullMode === "error-disk") { send({ error: "write C:\\Users\\x\\.ollama\\models\\blobs\\sha256-aaaa-partial: There is not enough space on the disk." }); return "END"; }
                    },
                    () => send({ status: `pulling ${D1}`, digest: D1, total: 1000, completed: 1000 }),
                    () => send({ status: `pulling ${D2}`, digest: D2, total: 100, completed: 100 }),
                    () => send({ status: "verifying sha256 digest" }),
                    () => send({ status: "writing manifest" }),
                    () => { if (!state.models.includes(payload.model)) state.models.push(payload.model); send({ status: "success" }); }
                ];
                (async () => {
                    for (const step of steps) {
                        await new Promise((r) => setTimeout(r, state.stepDelay));
                        const outcome = step();
                        if (outcome === "DROP") return res.destroy();
                        if (outcome === "END") return res.end();
                    }
                    res.end();
                })();
                return;
            }
            json(404, { error: "not found" });
        });
    });
    server.on("connection", (s) => { sockets.add(s); s.on("close", () => sockets.delete(s)); });
    return {
        state, server,
        listen: (port = 0) => new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server.address().port))),
        close: () => new Promise((resolve) => { for (const s of sockets) s.destroy(); server.close(() => resolve()); }),
        get port() { return server.address() && server.address().port; }
    };
}

/** Faux spawn : enregistre les appels, émet "spawn", exécute un effet (ex. démarrer le faux serveur). */
function createFakeSpawn(onSpawn) {
    const fn = (cmd, args, opts) => {
        fn.calls.push({ cmd, args, opts });
        const child = new EventEmitter();
        child.pid = 4242;
        child.unref = () => {};
        setImmediate(() => { child.emit("spawn"); if (onSpawn) onSpawn(child, cmd, args); });
        return child;
    };
    fn.calls = [];
    return fn;
}

/** Faux système de fichiers : seuls les chemins fournis existent. */
function createFakeFs(files) {
    return {
        files,
        statSync(p) { if (files.has(p)) return { isFile: () => true, size: 1 }; const e = new Error("ENOENT"); e.code = "ENOENT"; throw e; },
        openSync() { return 99; },
        closeSync() {}
    };
}

const WIN_ENV = Object.freeze({
    LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local", ProgramFiles: "C:\\Program Files",
    SystemRoot: "C:\\Windows", USERPROFILE: "C:\\Users\\Alice", PATH: "C:\\Windows\\System32;C:\\Windows"
});
const WIN_EXE = "C:\\Users\\Alice\\AppData\\Local\\Programs\\Ollama\\ollama.exe";
const WIN_APP = "C:\\Users\\Alice\\AppData\\Local\\Programs\\Ollama\\ollama app.exe";

/** Faux reg.exe : { installLocation, userPath } */
function createFakeReg({ installLocation = null, userPath = null } = {}) {
    return (file, args, opts, cb) => {
        const key = args[1];
        if (/_is1$/.test(key) && installLocation) return cb(null, `\r\n${key}\r\n    InstallLocation    REG_SZ    ${installLocation}\r\n\r\n`);
        if (key === "HKCU\\Environment" && userPath) return cb(null, `\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    ${userPath}\r\n\r\n`);
        cb(new Error("ERROR: The system was unable to find the specified registry key or value."));
    };
}

const FAST = { probe: 500, startup: 2500, postInstallGrace: 1200, stoppedGrace: 100, poll: 20, pullRetryDelay: 10 };

module.exports = { createMockOllama, createFakeSpawn, createFakeFs, createFakeReg, WIN_ENV, WIN_EXE, WIN_APP, FAST };
