"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { analyzeNsh } = require("../scripts/audit-installer-nsh.js");

const ROOT = path.join(__dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const fixture = (name) => fs.readFileSync(path.join(__dirname, "fixtures", name), "utf8");

test("NSIS : les cibles nsis ET nsisWeb pointent vers un fichier VERSIONNÉ (plus vers build/, ignoré par git)", () => {
    for (const target of ["nsis", "nsisWeb"]) {
        const include = pkg.build[target].include;
        assert.equal(include, "installer/hare-installer.nsh", `${target}.include`);
        assert.ok(!include.startsWith("build/"), "le dossier build/ est ignoré par git");
        assert.ok(fs.existsSync(path.join(ROOT, include)), `${include} doit exister dans le dépôt`);
    }
});

test("NSIS : le fichier d'extensions ne contient plus aucune étape Ollama / « Enable local AI features »", () => {
    const text = fs.readFileSync(path.join(ROOT, pkg.build.nsis.include), "utf8");
    const result = analyzeNsh(text);
    assert.equal(result.hasOllama, false, JSON.stringify(result.ollamaLines));
    assert.equal(result.customPages, 0, "aucune page personnalisée");
    assert.deepEqual(result.macros, [], "aucune macro : tout est géré par electron-builder");
    assert.doesNotMatch(text, /^\s*(Page\s+custom|nsDialogs::|inetc::|NSISdl::|ExecWait)/im);
    assert.doesNotMatch(text, /Enable local AI features/i);
});

test("NSIS : le fichier d'extensions n'est pas ignoré par git (contrairement à build/installer.nsh)", (t) => {
    const r = spawnSync("git", ["check-ignore", "-q", "installer/hare-installer.nsh"], { cwd: ROOT });
    if (r.error || r.status === 128) return t.skip("pas de dépôt git disponible");
    assert.equal(r.status, 1, "git doit considérer ce fichier comme suivi (non ignoré)");
});

test("NSIS : toutes les autres fonctions de l'installateur sont préservées", () => {
    for (const target of ["nsis", "nsisWeb"]) {
        const n = pkg.build[target];
        assert.equal(n.oneClick, false, `${target}.oneClick (assistant en plusieurs étapes)`);
        assert.equal(n.perMachine, true, `${target}.perMachine (tous les utilisateurs)`);
        assert.equal(n.allowToChangeInstallationDirectory, true, `${target} : choix du répertoire`);
        assert.equal(n.createDesktopShortcut, true, `${target} : raccourci bureau`);
        assert.equal(n.createStartMenuShortcut, true, `${target} : raccourci menu Démarrer`);
        assert.equal(n.shortcutName, "Hare Browser");
    }
    assert.equal(pkg.build.nsis.runAfterFinish, true, "lancement de Hare Browser après installation");
});

test("NSIS : le fichier d'extensions et l'outil d'audit ne sont pas embarqués dans l'application", () => {
    const excluded = pkg.build.files.filter((f) => f.startsWith("!"));
    assert.ok(excluded.includes("!installer/**/*"));
    assert.ok(excluded.includes("!scripts/audit-installer-nsh.js"));
    assert.ok(excluded.includes("!tests/**/*"));
});

test("la version reste 1.0.4 (package.json et package-lock.json)", () => {
    const lock = JSON.parse(fs.readFileSync(path.join(ROOT, "package-lock.json"), "utf8"));
    assert.equal(pkg.version, "1.0.4");
    assert.equal(lock.version, "1.0.4");
    assert.equal(lock.packages[""].version, "1.0.4");
});

test("audit : repère l'ancienne page « Local AI Assistant (Ollama) » et la case « Enable local AI features »", () => {
    const r = analyzeNsh(fixture("installer-old-style.nsh"));
    assert.equal(r.hasOllama, true);
    assert.ok(r.ollamaLines.some((l) => /Enable local AI features/.test(l.text)));
    assert.ok(r.ollamaLines.some((l) => /Local AI Assistant \(Ollama\)/.test(l.text)));
    assert.ok(r.ollamaLines.some((l) => /OllamaSetup/.test(l.text)));
    assert.ok(r.customPages >= 1);
    assert.ok(r.ollamaMacros.includes("customInstall"));
});

test("audit : distingue les macros Ollama (à abandonner) des macros sans rapport (à préserver)", () => {
    const r = analyzeNsh(fixture("installer-mixed.nsh"));
    assert.deepEqual(r.ollamaMacros, ["customInstall"]);
    assert.deepEqual(r.otherMacros, ["customUnInstall"]);
});

test("audit en ligne de commande : code 1 si Ollama trouvé, 0 sinon, 2 si fichier absent", () => {
    const run = (file) => spawnSync(process.execPath, [path.join(ROOT, "scripts", "audit-installer-nsh.js"), file], { encoding: "utf8" });
    assert.equal(run(path.join(__dirname, "fixtures", "installer-old-style.nsh")).status, 1);
    assert.equal(run(path.join(ROOT, "installer", "hare-installer.nsh")).status, 0);
    assert.equal(run(path.join(__dirname, "fixtures", "n-existe-pas.nsh")).status, 2);
});

/* ======================= Vérification d'un installateur NSIS COMPILÉ ======================= */
const zlib = require("zlib");
const { inspectInstaller } = require("../scripts/check-installer-no-ollama.js");
const MAGIC = Buffer.concat([Buffer.from([0xef, 0xbe, 0xad, 0xde]), Buffer.from("NullsoftInst", "latin1")]);

/** Fabrique un faux installateur NSIS : signature + en-tête (compressé en deflate, comme electron-builder). */
function fakeInstaller(headerBuffer, { compress = "deflate" } = {}) {
    let body = headerBuffer; let flag = 0;
    if (compress === "deflate") { body = zlib.deflateRawSync(headerBuffer); flag = 0x80000000; }
    if (compress === "lzma") { body = Buffer.concat([Buffer.from([0x5d, 0, 0, 0x80, 0]), headerBuffer]); flag = 0x80000000; }
    const size = Buffer.alloc(4); size.writeUInt32LE((body.length | flag) >>> 0);
    return Buffer.concat([Buffer.alloc(64, 0x4d), Buffer.alloc(4), MAGIC, Buffer.alloc(8), size, body, Buffer.alloc(32)]);
}
const utf16 = (s) => Buffer.from(s, "utf16le");

test("installateur compilé : en-tête sans étape Ollama → propre (la description de l'appli « powered by Ollama » n'est PAS un faux positif)", () => {
    const header = Buffer.concat([utf16("Hare Browser\0Choose Install Location\0Comments\0Multi-tile web browser with a local AI assistant powered by Ollama.\0")]);
    const r = inspectInstaller(fakeInstaller(header));
    assert.deepEqual(r.found, []);
    assert.ok(r.headerBytes > 0);
});

test("installateur compilé : la page « Local AI Assistant (Ollama) » et la case « Enable local AI features » sont détectées (UTF-16)", () => {
    const header = utf16("Page\0Local AI Assistant (Ollama)\0Enable local AI features\0https://ollama.com/download/OllamaSetup.exe\0");
    const found = inspectInstaller(fakeInstaller(header)).found.map((f) => f.text);
    assert.ok(found.includes("Enable local AI features"));
    assert.ok(found.includes("Local AI Assistant (Ollama)"));
    assert.ok(found.includes("OllamaSetup"));
    assert.ok(found.includes("ollama.com/download"));
});

test("installateur compilé : détection insensible à la casse et en ASCII", () => {
    assert.ok(inspectInstaller(fakeInstaller(utf16("ENABLE LOCAL AI FEATURES"))).found.length >= 1);
    assert.ok(inspectInstaller(fakeInstaller(Buffer.from("xx OllamaSetup.exe xx", "latin1"))).found.some((f) => f.text === "OllamaSetup"));
});

test("installateur compilé : en-tête non compressé également pris en charge", () => {
    assert.equal(inspectInstaller(fakeInstaller(utf16("Enable local AI features"), { compress: "none" })).found.length, 1);
});

test("installateur compilé : en-tête LZMA → « vérification impossible », JAMAIS déclaré propre", () => {
    assert.throws(() => inspectInstaller(fakeInstaller(utf16("rien"), { compress: "lzma" })), (e) => e.code === "UNSUPPORTED");
});

test("installateur compilé : fichier qui n'est pas un installateur NSIS → erreur explicite", () => {
    assert.throws(() => inspectInstaller(Buffer.from("MZ pas un installateur")), (e) => e.code === "INVALID");
});

test("installateur compilé : codes de sortie de la ligne de commande (0 propre, 1 trouvé, 2 invalide, 3 impossible)", () => {
    const os = require("os");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hare-nsis-"));
    const write = (name, buf) => { const f = path.join(dir, name); fs.writeFileSync(f, buf); return f; };
    const run = (f) => spawnSync(process.execPath, [path.join(ROOT, "scripts", "check-installer-no-ollama.js"), f], { encoding: "utf8" }).status;
    assert.equal(run(write("propre.exe", fakeInstaller(utf16("Hare Browser")))), 0);
    assert.equal(run(write("ollama.exe", fakeInstaller(utf16("Enable local AI features")))), 1);
    assert.equal(run(write("invalide.exe", Buffer.from("non"))), 2);
    assert.equal(run(write("lzma.exe", fakeInstaller(utf16("x"), { compress: "lzma" }))), 3);
});
