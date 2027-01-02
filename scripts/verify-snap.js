#!/usr/bin/env node
"use strict";
/**
 * Vérifie le CONTENU d'un paquet Snap de Hare Browser (sans l'installer ni l'exécuter).
 *
 *   node scripts/verify-snap.js dist/Hare-Browser-1.0.4-amd64.snap [--base core24]
 *   (nécessite `unsquashfs` : sudo apt install squashfs-tools)
 *
 * Il aurait détecté le défaut d'origine : modèle `snap-template-electron-4.0-2-amd64.tar` embarqué sans être extrait
 * et scripts desktop-init.sh / desktop-common.sh / desktop-gnome-specific.sh absents (electron-builder 26.15.3, base core20).
 * Limites : ce sont des contrôles STATIQUES. Ils ne remplacent pas un `snap run hare-browser` réel (voir docs/SNAP.md).
 * Code de sortie : 0 = tout est conforme ; 1 = au moins un contrôle échoue ; 2 = fichier illisible.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const REQUIRED_PLUGS = ["browser-support", "network", "home", "audio-playback", "audio-record", "camera", "cups-control", "password-manager-service"];
const LEGACY_SCRIPTS = ["desktop-init.sh", "desktop-common.sh", "desktop-gnome-specific.sh"];
const REQUIRED_ASAR_FILES = ["main.js", "preload.js", "index.html", "i18n.js", "ollama-service.js", "startup-log-filter.js", "package.json", "welcome.html"];

/* ----------------------------- lecture d'une archive asar ----------------------------- */
function parseAsar(buffer) {
    const headerSize = buffer.readUInt32LE(4);
    const jsonLength = buffer.readUInt32LE(12);
    const header = JSON.parse(buffer.toString("utf8", 16, 16 + jsonLength));
    const base = 8 + headerSize;
    const files = new Map();
    (function walk(node, prefix) {
        for (const [name, entry] of Object.entries(node.files || {})) {
            const p = prefix ? `${prefix}/${name}` : name;
            if (entry.files) walk(entry, p);
            else files.set(p, entry);
        }
    })(header, "");
    return {
        files,
        has: (p) => files.has(p),
        read: (p) => {
            const e = files.get(p);
            if (!e || e.unpacked) return null;
            const start = base + Number(e.offset);
            return buffer.subarray(start, start + e.size);
        }
    };
}

/** Dépendances de production (fermeture transitive) lues dans l'asar ; les dépendances optionnelles sont ignorées. */
function missingProductionDependencies(asar, unpackedHas) {
    const missing = [];
    const seen = new Set();
    const rootPkg = JSON.parse(asar.read("package.json").toString("utf8"));
    const queue = Object.keys(rootPkg.dependencies || {}).map((name) => ({ name, from: "package.json", parent: "" }));
    while (queue.length) {
        const { name, from, parent } = queue.shift();
        // Résolution Node : node_modules imbriqué du parent, puis remontée jusqu'à la racine.
        const candidates = [];
        let scope = parent;
        for (;;) {
            candidates.push(`${scope ? scope + "/" : ""}node_modules/${name}`);
            if (!scope) break;
            scope = scope.replace(/\/?node_modules\/(?:@[^/]+\/)?[^/]+$/, "");
        }
        const found = candidates.find((c) => asar.has(`${c}/package.json`) || unpackedHas(`${c}/package.json`));
        if (!found) { missing.push(`${name} (requis par ${from})`); continue; }
        if (seen.has(found)) continue;
        seen.add(found);
        const raw = asar.read(`${found}/package.json`);
        if (!raw) continue;
        const pkg = JSON.parse(raw.toString("utf8"));
        for (const dep of Object.keys(pkg.dependencies || {})) queue.push({ name: dep, from: name, parent: found });
    }
    return missing;
}

/* ----------------------------- analyse du snap.yaml (texte canonique de snapd) ----------------------------- */
function topLevelScalar(yaml, key) {
    const m = new RegExp(`^${key}:\\s*(.+?)\\s*$`, "m").exec(yaml);
    return m ? m[1].replace(/^["']|["']$/g, "") : null;
}
function section(yaml, key) {
    const m = new RegExp(`^${key}:\\s*\\n((?:[ \\t]+.*\\n?|\\n)*)`, "m").exec(yaml);
    return m ? m[1] : "";
}
/** Les listes YAML peuvent être indentées (ancien format) ou non (PyYAML, utilisé par snapcraft) : on accepte les deux. */
function appInfo(yaml, appName) {
    const apps = section(yaml, "apps");
    const m = new RegExp(`^  ${appName}:\\s*\\n((?:    .*\\n?|\\n)*)`, "m").exec(apps);
    if (!m) return null;
    const lists = {};
    let command = null;
    let key = null;
    for (const line of m[1].split("\n")) {
        const k = /^ {4}([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
        if (k) {
            key = k[1];
            if (key === "command") command = k[2].replace(/^["']|["']$/g, "");
            else if (k[2].startsWith("[")) lists[key] = k[2].slice(1, -1).split(",").map((x) => x.trim()).filter(Boolean);
            else lists[key] = lists[key] || [];
            continue;
        }
        const item = /^ {4,}- (.+)$/.exec(line);
        if (item && key && lists[key]) lists[key].push(item[1].trim().replace(/^["']|["']$/g, ""));
    }
    return { command, plugs: lists.plugs || [], commandChain: lists["command-chain"] || [] };
}

/**
 * reader : { list(): string[] (chemins relatifs à la racine du snap), read(path): Buffer|null }
 * Retourne { checks: [{ id, ok, message }], ok }.
 */
function verifySnapContents(reader, { expectedBase = "core24", appName = "hare-browser", expectedVersion = null } = {}) {
    const checks = [];
    const add = (id, ok, message) => checks.push({ id, ok: !!ok, message });
    const files = new Set(reader.list());
    const anyFile = (re) => [...files].some((f) => re.test(f));

    const yamlBuf = reader.read("meta/snap.yaml");
    if (!yamlBuf) {
        add("snap-yaml", false, "meta/snap.yaml introuvable : ce n'est pas un snap valide.");
        return { checks, ok: false };
    }
    const yaml = yamlBuf.toString("utf8");
    const base = topLevelScalar(yaml, "base");
    const confinement = topLevelScalar(yaml, "confinement");
    add("base", base === expectedBase, `base : ${base} (attendu : ${expectedBase})`);
    add("confinement", confinement === "strict", `confinement : ${confinement} (attendu : strict)`);
    if (expectedVersion) add("version", topLevelScalar(yaml, "version") === expectedVersion, `version : ${topLevelScalar(yaml, "version")} (attendu : ${expectedVersion})`);

    const app = appInfo(yaml, appName);
    const cmd = (app && app.command) || "";
    const cmdScript = cmd === "command.sh" && files.has("command.sh") ? (reader.read("command.sh") || Buffer.alloc(0)).toString("utf8") : "";
    const validCmd = /(^|\s)app\/hare-browser(\s|$)/.test(cmd) || (cmd === "command.sh" && /\$SNAP\/app\/hare-browser/.test(cmdScript));
    add("app", !!app && validCmd, `application « ${appName} » : commande « ${app && app.command} »`);
    const plugs = app ? app.plugs : [];
    for (const plug of REQUIRED_PLUGS) add(`plug:${plug}`, plugs.includes(plug), `plug ${plug} ${plugs.includes(plug) ? "déclaré" : "MANQUANT"}`);

    // Chargement de l'environnement graphique : modèle historique (scripts) OU extension GNOME (chaîne de commande + contenu).
    const legacyBase = /^core(18|20|22)?$/.test(base || "");
    const hasTemplateTar = anyFile(/^snap-template-electron-.*\.tar(\.\w+)?$/);
    add("no-template-tar", !hasTemplateTar, hasTemplateTar ? "archive snap-template-electron-*.tar embarquée SANS être extraite (défaut electron-builder 26.15.3)" : "aucune archive de modèle embarquée");
    if (legacyBase) {
        for (const script of LEGACY_SCRIPTS) add(`script:${script}`, files.has(script), `${script} ${files.has(script) ? "présent" : "ABSENT"}`);
    } else {
        const chain = app ? app.commandChain.join(" ") : "";
        add("desktop-launch", /desktop-launch/.test(chain), `chaîne de commande : ${chain || "(vide)"}`);
        add("gpu-wrapper", /gpu-2404-wrapper/.test(chain), "gpu-2404-wrapper (pilotes Mesa) " + (/gpu-2404-wrapper/.test(chain) ? "présent" : "ABSENT"));
        add("content-gnome", /^  gnome-\d+-\d+:\s*$/m.test(section(yaml, "plugs")), "plug de contenu gnome-XX-XXXX " + (/^  gnome-\d+-\d+:\s*$/m.test(section(yaml, "plugs")) ? "déclaré" : "ABSENT"));
        add("content-gpu", /^  gpu-2404:\s*$/m.test(section(yaml, "plugs")), "plug de contenu gpu-2404 (Mesa) " + (/^  gpu-2404:\s*$/m.test(section(yaml, "plugs")) ? "déclaré" : "ABSENT"));
    }

    add("electron-binary", files.has("app/hare-browser"), "app/hare-browser " + (files.has("app/hare-browser") ? "présent" : "ABSENT"));
    // Depuis Electron 44.13+, chrome-sandbox n’est plus embarqué sous Linux (--no-sandbox via command.sh)

    // Bibliothèques empaquetées (stage-packages) et polices
    const libs = [["libnss3", /^usr\/lib\/[^/]+\/libnss3\.so/], ["libnspr4", /^usr\/lib\/[^/]+\/libnspr4\.so/], ["libsecret", /^usr\/lib\/[^/]+\/libsecret-1\.so/]];
    for (const [name, re] of libs) add(`lib:${name}`, anyFile(re), `${name} ${anyFile(re) ? "présente" : "ABSENTE"}`);
    const hasFont = anyFile(/^usr\/share\/fonts\/.*LiberationSans-Regular\.ttf$/);
    add("fonts", hasFont, "police proportionnelle Liberation Sans " + (hasFont ? "présente" : "ABSENTE (risque de rendu monospace)"));

    // app.asar : fichiers de l'application + dépendances JavaScript
    const asarBuf = reader.read("app/resources/app.asar");
    if (!asarBuf) {
        add("asar", false, "app/resources/app.asar ABSENT");
    } else {
        let asar;
        try { asar = parseAsar(asarBuf); } catch (error) { add("asar", false, `app.asar illisible : ${error.message}`); }
        if (asar) {
            for (const f of REQUIRED_ASAR_FILES) add(`asar:${f}`, asar.has(f), `app.asar/${f} ${asar.has(f) ? "présent" : "ABSENT"}`);
            const unpackedHas = (p) => files.has(`app/resources/app.asar.unpacked/${p}`);
            const missing = asar.has("package.json") ? missingProductionDependencies(asar, unpackedHas) : ["package.json illisible"];
            add("asar-dependencies", missing.length === 0, missing.length ? `dépendances de production MANQUANTES : ${missing.join(", ")}` : "toutes les dépendances de production sont présentes");
            const stray = [...asar.files.keys()].filter((p) => /^(tests|installer)\//.test(p) || /^(smoke-electron\.js)$/.test(p));
            add("asar-clean", stray.length === 0, stray.length ? `fichiers de test/outillage embarqués : ${stray.slice(0, 3).join(", ")}` : "aucun fichier de test embarqué");
            const hasKeyringNode = anyFile(/^app\/resources\/app\.asar\.unpacked\/node_modules\/@napi-rs\/keyring-linux-[^/]+\/.*\.node$/);
            add("keyring-native", hasKeyringNode, "module natif @napi-rs/keyring (Linux) " + (hasKeyringNode ? "présent (hors asar)" : "ABSENT (mots de passe inutilisables)"));
            if (expectedVersion && asar.has("package.json")) add("asar-version", JSON.parse(asar.read("package.json").toString("utf8")).version === expectedVersion, "version embarquée dans app.asar");
        }
    }
    return { checks, ok: checks.every((c) => c.ok) };
}

/* ----------------------------- lecteur « vrai snap » (unsquashfs) ----------------------------- */
function squashfsReader(snapPath) {
    const run = (args) => spawnSync("unsquashfs", args, { maxBuffer: 1024 * 1024 * 1024 });
    const probe = spawnSync("unsquashfs", ["-version"]);
    if (probe.error) throw Object.assign(new Error("unsquashfs introuvable (sudo apt install squashfs-tools)"), { code: "NO_UNSQUASHFS" });
    const listing = run(["-l", snapPath]);
    if (listing.status !== 0) throw Object.assign(new Error(`lecture impossible : ${String(listing.stderr).trim().split("\n").pop()}`), { code: "BAD_SNAP" });
    const list = String(listing.stdout).split("\n").filter((l) => l.startsWith("squashfs-root/")).map((l) => l.slice("squashfs-root/".length)).filter(Boolean);
    return {
        list: () => list,
        read: (p) => {
            if (!list.includes(p)) return null;
            const r = run(["-cat", snapPath, p]);
            return r.status === 0 ? r.stdout : null;
        }
    };
}

module.exports = { verifySnapContents, parseAsar, missingProductionDependencies, squashfsReader, REQUIRED_PLUGS };

if (require.main === module) {
    const args = process.argv.slice(2);
    const snapPath = args.find((a) => !a.startsWith("--"));
    const baseIdx = args.indexOf("--base");
    const expectedBase = baseIdx >= 0 ? args[baseIdx + 1] : "core24";
    if (!snapPath || !fs.existsSync(snapPath)) {
        console.error("Usage : node scripts/verify-snap.js <paquet.snap> [--base core24]");
        process.exit(2);
    }
    try {
        const expectedVersion = require(path.join(__dirname, "..", "package.json")).version;
        const result = verifySnapContents(squashfsReader(snapPath), { expectedBase, expectedVersion });
        console.log(`Snap : ${snapPath}`);
        for (const c of result.checks) console.log(`  ${c.ok ? "OK    " : "ÉCHEC "} ${c.message}`);
        const failed = result.checks.filter((c) => !c.ok).length;
        console.log(failed ? `\n${failed} contrôle(s) en échec sur ${result.checks.length}.` : `\nTous les contrôles (${result.checks.length}) sont conformes.`);
        process.exit(result.ok ? 0 : 1);
    } catch (error) {
        console.error(error.message);
        process.exit(2);
    }
}
