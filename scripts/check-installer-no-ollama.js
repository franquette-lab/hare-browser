#!/usr/bin/env node
"use strict";
/**
 * Vérifie qu'un installateur NSIS COMPILÉ (ex. dist/Hare-Browser-Setup-1.0.4.exe) ne contient plus l'ancienne étape
 * « Local AI Assistant (Ollama) » / « Enable local AI features » ni le téléchargement d'OllamaSetup.
 *
 *   node scripts/check-installer-no-ollama.js <installateur.exe>
 *
 * Méthode : l'en-tête d'un installateur NSIS (pages, textes, commandes) est stocké compressé ; on le décompresse (deflate,
 * compression utilisée par electron-builder pour l'en-tête) puis on y cherche les textes en UTF-16 et en ASCII.
 * Code de sortie : 0 = propre ; 1 = étape Ollama trouvée ; 2 = fichier invalide ; 3 = vérification impossible
 * (compression d'en-tête non prise en charge : on ne déclare JAMAIS « propre » sans avoir pu lire l'en-tête).
 */
const fs = require("fs");
const zlib = require("zlib");

const MAGIC = Buffer.concat([Buffer.from([0xef, 0xbe, 0xad, 0xde]), Buffer.from("NullsoftInst", "latin1")]);
const FORBIDDEN = [
    "Enable local AI features",
    "Local AI Assistant (Ollama)",
    "OllamaSetup",
    "ollama.com/download",
    "ollama/ollama/releases"
];

function readNsisHeader(buffer) {
    const at = buffer.indexOf(MAGIC);
    if (at < 0) throw Object.assign(new Error("Signature NSIS introuvable : ce fichier n'est pas un installateur NSIS."), { code: "INVALID" });
    const body = at + MAGIC.length + 8; // 8 octets : tailles de l'en-tête et des données
    const raw = buffer.readUInt32LE(body);
    const compressed = (raw & 0x80000000) !== 0;
    const size = raw & 0x7fffffff;
    const chunk = buffer.subarray(body + 4, body + 4 + size);
    if (!compressed) return chunk;
    if (chunk[0] === 0x5d || (chunk[0] === 0x42 && chunk[1] === 0x5a)) {
        throw Object.assign(new Error("En-tête compressé en LZMA/bzip2 : vérification impossible avec cet outil."), { code: "UNSUPPORTED" });
    }
    try {
        return zlib.inflateRawSync(chunk);
    } catch (error) {
        throw Object.assign(new Error(`Décompression de l'en-tête impossible (${error.message}).`), { code: "UNSUPPORTED" });
    }
}

function inspectInstaller(buffer) {
    const header = readNsisHeader(buffer);
    const lower = header.toString("latin1").toLowerCase();
    const found = [];
    for (const needle of FORBIDDEN) {
        const asUtf16 = Buffer.from(needle.toLowerCase(), "utf16le");
        const hits = countOccurrences(header, asUtf16, true) + countOccurrences(Buffer.from(lower, "latin1"), Buffer.from(needle.toLowerCase(), "latin1"));
        if (hits > 0) found.push({ text: needle, occurrences: hits });
    }
    return { headerBytes: header.length, found };
}

function countOccurrences(haystack, needle, caseInsensitiveUtf16 = false) {
    let source = haystack;
    if (caseInsensitiveUtf16) source = Buffer.from(haystack.toString("utf16le").toLowerCase(), "utf16le");
    let count = 0;
    for (let i = source.indexOf(needle); i >= 0; i = source.indexOf(needle, i + 1)) count++;
    return count;
}

module.exports = { inspectInstaller, readNsisHeader, FORBIDDEN };

if (require.main === module) {
    const file = process.argv[2];
    if (!file || !fs.existsSync(file)) {
        console.error("Usage : node scripts/check-installer-no-ollama.js <installateur.exe>");
        process.exit(2);
    }
    try {
        const result = inspectInstaller(fs.readFileSync(file));
        console.log(`Installateur : ${file} (en-tête NSIS décompressé : ${result.headerBytes} octets)`);
        if (result.found.length) {
            console.log("ÉTAPE OLLAMA PRÉSENTE :");
            result.found.forEach((f) => console.log(`  - « ${f.text} » : ${f.occurrences} occurrence(s)`));
            process.exit(1);
        }
        console.log("OK : aucune trace de l'étape « Local AI Assistant (Ollama) » ni d'OllamaSetup.");
    } catch (error) {
        console.error(error.message);
        process.exit(error.code === "UNSUPPORTED" ? 3 : 2);
    }
}
