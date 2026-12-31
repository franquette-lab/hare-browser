"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { isExpectedOptionalRequireFailure } = require("../startup-log-filter.js");

const notFound = Object.assign(new Error("Cannot find module 'debug'"), { code: "MODULE_NOT_FOUND" });

test("faux positif supprimé : follow-redirects qui essaie son `debug` optionnel (chemins POSIX, Windows et asar)", () => {
    for (const parent of [
        "/snap/hare-browser/x1/app/resources/app.asar/node_modules/follow-redirects/debug.js",
        "C:\\Program Files\\Hare Browser\\resources\\app.asar\\node_modules\\follow-redirects\\debug.js",
        "/home/u/hare-browser/node_modules/follow-redirects/index.js"
    ]) assert.equal(isExpectedOptionalRequireFailure("debug", parent, notFound), true, parent);
});

test("les VRAIES erreurs de chargement restent signalées", () => {
    const fr = "/x/node_modules/follow-redirects/debug.js";
    assert.equal(isExpectedOptionalRequireFailure("debug", "/x/node_modules/autre-paquet/index.js", notFound), false, "debug requis par un autre paquet");
    assert.equal(isExpectedOptionalRequireFailure("@napi-rs/keyring", fr, notFound), false, "autre module demandé par follow-redirects");
    assert.equal(isExpectedOptionalRequireFailure("debug", fr, Object.assign(new SyntaxError("boom"), { code: "ERR_X" })), false, "debug présent mais cassé");
    assert.equal(isExpectedOptionalRequireFailure("debug", undefined, notFound), false, "parent inconnu");
    assert.equal(isExpectedOptionalRequireFailure("debug", fr, null), false);
    assert.equal(isExpectedOptionalRequireFailure("debug", "/x/main.js", notFound), false, "Hare lui-même requiert debug : à signaler");
});

test("scénario réel : follow-redirects sans le paquet `debug` ne produit AUCUNE entrée de journal ; une vraie erreur est journalisée", (t) => {
    let source;
    try { source = path.dirname(require.resolve("follow-redirects/package.json")); } catch { return t.skip("follow-redirects non installé (npm install requis)"); }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hare-fr-"));
    fs.cpSync(source, path.join(dir, "node_modules", "follow-redirects"), { recursive: true }); // sans `debug`, comme dans app.asar
    const script = `
        const Module = require("module");
        const { installModuleLoadLogger } = require(${JSON.stringify(path.join(__dirname, "..", "startup-log-filter.js"))});
        const logged = [];
        installModuleLoadLogger(Module, (request) => logged.push(request));
        const fr = require(${JSON.stringify(path.join(dir, "node_modules", "follow-redirects", "debug.js"))});
        fr("message de test");
        try { require("module-qui-n-existe-pas-xyz"); } catch {}
        console.log(JSON.stringify(logged));`;
    const r = spawnSync(process.execPath, ["-e", script], { encoding: "utf8", env: { PATH: process.env.PATH }, cwd: dir });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout.trim().split("\n").pop()), ["module-qui-n-existe-pas-xyz"]);
});
