"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { verifySnapContents, parseAsar, squashfsReader } = require("../scripts/verify-snap.js");

/* ---------- fabrique d'archives asar (format officiel : en-tête « pickle » + JSON + données) ---------- */
function buildAsar(tree) {
    const root = { files: {} }; const chunks = []; let offset = 0;
    for (const [p, content] of Object.entries(tree)) {
        const data = Buffer.from(content); const parts = p.split("/"); let node = root;
        for (const part of parts.slice(0, -1)) node = (node.files[part] = node.files[part] || { files: {} });
        node.files[parts[parts.length - 1]] = { size: data.length, offset: String(offset) };
        chunks.push(data); offset += data.length;
    }
    const json = Buffer.from(JSON.stringify(root));
    const payload = Buffer.alloc(4 + ((json.length + 3) & ~3)); payload.writeInt32LE(json.length, 0); json.copy(payload, 4);
    const headerPickle = Buffer.alloc(4 + payload.length); headerPickle.writeUInt32LE(payload.length, 0); payload.copy(headerPickle, 4);
    const sizeBuf = Buffer.alloc(8); sizeBuf.writeUInt32LE(4, 0); sizeBuf.writeUInt32LE(headerPickle.length, 4);
    return Buffer.concat([sizeBuf, headerPickle, ...chunks]);
}

const PLUGS = ["browser-support", "network", "home", "audio-playback", "audio-record", "camera", "cups-control", "password-manager-service"];
function snapYaml({ base = "core24", confinement = "strict", style = "pyyaml", plugs = PLUGS, chain = true, content = true, version = "1.0.4" } = {}) {
    const bullet = (items, indent) => items.map((i) => `${" ".repeat(indent)}- ${i}`).join("\n");
    const ind = style === "pyyaml" ? 4 : 6;
    return `name: hare-browser
version: ${version}
base: ${base}
confinement: ${confinement}
grade: stable
apps:
  hare-browser:
    command: app/hare-browser --no-sandbox
    plugs:
${bullet(plugs, ind)}
${chain ? `    command-chain:\n${bullet(["snap/command-chain/gpu-2404-wrapper", "snap/command-chain/desktop-launch"], ind)}` : ""}
    desktop: meta/gui/hare-browser.desktop
${content ? `plugs:
  gnome-46-2404:
    interface: content
    default-provider: gnome-46-2404
    target: $SNAP/gnome-platform
  gpu-2404:
    interface: content
    default-provider: mesa-2404
    target: $SNAP/gpu-2404
` : ""}`;
}

const GOOD_ASAR = {
    "main.js": "//", "preload.js": "//", "index.html": "<html>", "i18n.js": "//", "ollama-service.js": "//", "startup-log-filter.js": "//", "welcome.html": "<html>",
    "package.json": JSON.stringify({ name: "hare-browser", version: "1.0.4", dependencies: { "follow-redirects": "^1.15.0", "@napi-rs/keyring": "^1.1.0", "chaine-a": "1.0.0" } }),
    "node_modules/follow-redirects/package.json": JSON.stringify({ name: "follow-redirects", peerDependenciesMeta: { debug: { optional: true } } }),
    "node_modules/@napi-rs/keyring/package.json": JSON.stringify({ name: "@napi-rs/keyring", optionalDependencies: { "@napi-rs/keyring-linux-x64-gnu": "1.0.0" } }),
    "node_modules/chaine-a/package.json": JSON.stringify({ name: "chaine-a", dependencies: { "chaine-b": "1.0.0" } }),
    "node_modules/chaine-b/package.json": JSON.stringify({ name: "chaine-b" })
};

/** Snap synthétique conforme ; `mutate` permet de retirer / modifier un élément. */
function makeReader({ yamlOptions, asarTree = GOOD_ASAR, drop = [], extra = {} } = {}) {
    const files = new Map([
        ["meta/snap.yaml", Buffer.from(snapYaml(yamlOptions))],
        ["app/hare-browser", Buffer.from("ELF")], ["app/chrome-sandbox", Buffer.from("ELF")],
        ["app/resources/app.asar", buildAsar(asarTree)],
        ["app/resources/app.asar.unpacked/node_modules/@napi-rs/keyring-linux-x64-gnu/keyring.linux-x64-gnu.node", Buffer.from("ELF")],
        ["usr/lib/x86_64-linux-gnu/libnss3.so", Buffer.from("x")], ["usr/lib/x86_64-linux-gnu/libnspr4.so", Buffer.from("x")],
        ["usr/lib/x86_64-linux-gnu/libsecret-1.so.0", Buffer.from("x")],
        ["usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf", Buffer.from("x")],
        ...Object.entries(extra).map(([k, v]) => [k, Buffer.from(v)])
    ]);
    for (const d of drop) files.delete(d);
    return { list: () => [...files.keys()], read: (p) => files.get(p) || null };
}
const run = (opts, verifyOptions = { expectedVersion: "1.0.4" }) => verifySnapContents(makeReader(opts), verifyOptions);
const failedIds = (r) => r.checks.filter((c) => !c.ok).map((c) => c.id);

test("snap core24 conforme : tous les contrôles passent (listes YAML indentées ET style PyYAML de snapcraft)", () => {
    for (const style of ["pyyaml", "indented"]) {
        const r = run({ yamlOptions: { style } });
        assert.deepEqual(failedIds(r), [], `style ${style}`);
        assert.equal(r.ok, true);
    }
});

test("défaut d'origine : archive de modèle .tar embarquée non extraite + scripts desktop-*.sh absents (base core20) → détecté", () => {
    const r = run({ yamlOptions: { base: "core20", chain: false, content: false }, extra: { "snap-template-electron-4.0-2-amd64.tar": "tar" } }, { expectedBase: "core20", expectedVersion: "1.0.4" });
    const failed = failedIds(r);
    assert.ok(failed.includes("no-template-tar"));
    for (const s of ["desktop-init.sh", "desktop-common.sh", "desktop-gnome-specific.sh"]) assert.ok(failed.includes(`script:${s}`), s);
    const fixed = run({ yamlOptions: { base: "core20", chain: false, content: false }, extra: { "desktop-init.sh": "#", "desktop-common.sh": "#", "desktop-gnome-specific.sh": "#" } }, { expectedBase: "core20", expectedVersion: "1.0.4" });
    assert.ok(!failedIds(fixed).some((id) => id.startsWith("script:") || id === "no-template-tar"));
});

test("mauvaise base ou confinement non strict → détecté", () => {
    assert.ok(failedIds(run({ yamlOptions: { base: "core20", chain: false, content: false } })).includes("base"));
    assert.ok(failedIds(run({ yamlOptions: { confinement: "devmode" } })).includes("confinement"));
});

test("chaque plug indispensable manquant est signalé (sans réseau, un navigateur ne charge rien)", () => {
    for (const plug of PLUGS) {
        const r = run({ yamlOptions: { plugs: PLUGS.filter((p) => p !== plug) } });
        assert.deepEqual(failedIds(r), [`plug:${plug}`], plug);
    }
});

test("environnement graphique : chaîne de commande, runtime GNOME et Mesa (gpu-2404) requis pour core24", () => {
    assert.ok(failedIds(run({ yamlOptions: { chain: false } })).includes("desktop-launch"));
    assert.ok(failedIds(run({ yamlOptions: { chain: false } })).includes("gpu-wrapper"));
    const noContent = failedIds(run({ yamlOptions: { content: false } }));
    assert.ok(noContent.includes("content-gnome") && noContent.includes("content-gpu"));
});

test("dépendances JavaScript : un module de production absent d'app.asar est signalé, y compris transitif", () => {
    const withoutFollow = { ...GOOD_ASAR }; delete withoutFollow["node_modules/follow-redirects/package.json"];
    const r1 = run({ asarTree: withoutFollow });
    assert.deepEqual(failedIds(r1), ["asar-dependencies"]);
    assert.match(r1.checks.find((c) => c.id === "asar-dependencies").message, /follow-redirects/);
    const withoutB = { ...GOOD_ASAR }; delete withoutB["node_modules/chaine-b/package.json"];
    assert.match(run({ asarTree: withoutB }).checks.find((c) => c.id === "asar-dependencies").message, /chaine-b \(requis par chaine-a\)/);
});

test("le module optionnel `debug` (peerDependency optionnelle de follow-redirects) n'est PAS un défaut", () => {
    assert.ok(!GOOD_ASAR["node_modules/debug/package.json"]);
    assert.equal(run({}).checks.find((c) => c.id === "asar-dependencies").ok, true);
});

test("fichiers de l'application manquants dans app.asar → signalés", () => {
    const tree = { ...GOOD_ASAR }; delete tree["ollama-service.js"]; delete tree["startup-log-filter.js"];
    assert.deepEqual(failedIds(run({ asarTree: tree })).sort(), ["asar:ollama-service.js", "asar:startup-log-filter.js"]);
});

test("fichiers de test ou d'outillage embarqués par erreur dans app.asar → signalés", () => {
    assert.ok(failedIds(run({ asarTree: { ...GOOD_ASAR, "tests/helpers.js": "//" } })).includes("asar-clean"));
    assert.ok(failedIds(run({ asarTree: { ...GOOD_ASAR, "installer/hare-installer.nsh": ";" } })).includes("asar-clean"));
});

test("polices, bibliothèques empaquetées, binaire Electron et module natif du trousseau requis", () => {
    assert.deepEqual(failedIds(run({ drop: ["usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf"] })), ["fonts"]);
    assert.deepEqual(failedIds(run({ drop: ["usr/lib/x86_64-linux-gnu/libsecret-1.so.0"] })), ["lib:libsecret"]);
    assert.deepEqual(failedIds(run({ drop: ["app/hare-browser"] })), ["electron-binary"]);
    assert.deepEqual(failedIds(run({ drop: ["app/resources/app.asar.unpacked/node_modules/@napi-rs/keyring-linux-x64-gnu/keyring.linux-x64-gnu.node"] })), ["keyring-native"]);
});

test("version : un snap qui n'est pas à la version attendue est refusé", () => {
    assert.ok(failedIds(run({ yamlOptions: { version: "1.0.3" } })).includes("version"));
});

test("archive sans meta/snap.yaml → refusée proprement", () => {
    const r = verifySnapContents({ list: () => [], read: () => null });
    assert.equal(r.ok, false);
    assert.equal(r.checks[0].id, "snap-yaml");
});

test("lecteur asar : compatible avec l'implémentation officielle (@electron/asar)", (t) => {
    let asarLib;
    try { asarLib = require("@electron/asar"); } catch { return t.skip("@electron/asar non installé"); }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hare-asar-")); const file = path.join(dir, "t.asar");
    fs.writeFileSync(file, buildAsar(GOOD_ASAR));
    const official = asarLib.listPackage(file, {}).map((p) => p.replace(/\\/g, "/").replace(/^\//, ""));
    const mine = parseAsar(fs.readFileSync(file));
    for (const key of Object.keys(GOOD_ASAR)) {
        assert.ok(official.includes(key), `l'implémentation officielle doit lire ${key}`);
        assert.ok(mine.has(key));
        assert.equal(mine.read(key).toString(), GOOD_ASAR[key]);
    }
});

test("lecteur squashfs réel (unsquashfs) : liste et lit un vrai snap minimal", (t) => {
    if (spawnSync("mksquashfs", ["-version"]).error || spawnSync("unsquashfs", ["-version"]).error) return t.skip("squashfs-tools non installé");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hare-sq-")); const root = path.join(dir, "root");
    const reader = makeReader({});
    for (const f of reader.list()) { const p = path.join(root, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, reader.read(f)); }
    const snapFile = path.join(dir, "test.snap");
    assert.equal(spawnSync("mksquashfs", [root, snapFile, "-noappend", "-quiet"]).status, 0);
    const r = verifySnapContents(squashfsReader(snapFile), { expectedVersion: "1.0.4" });
    assert.deepEqual(failedIds(r), []);
});
