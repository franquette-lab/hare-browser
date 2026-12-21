#!/usr/bin/env node
"use strict";
/**
 * Audit d'un fichier installer.nsh : repère les éléments liés à l'ancienne étape « Local AI Assistant (Ollama) »
 * (page personnalisée, case « Enable local AI features », téléchargement / exécution d'OllamaSetup) et liste les
 * macros qui ne concernent PAS Ollama, afin de ne rien perdre en abandonnant l'ancien fichier.
 *
 *   node scripts/audit-installer-nsh.js [chemin]      (défaut : build/installer.nsh)
 * Code de sortie : 0 = aucune référence à Ollama ; 1 = références trouvées ; 2 = fichier introuvable.
 */
const fs = require("fs");
const path = require("path");

const OLLAMA_PATTERNS = [
    /ollama/i,
    /enable local ai/i,
    /local ai assistant/i,
    /OllamaSetup/i
];

function analyzeNsh(text) {
    const lines = text.split(/\r?\n/);
    const macros = [];
    let current = null;
    lines.forEach((line, index) => {
        const open = /^\s*!macro\s+(\S+)/i.exec(line);
        if (open) current = { name: open[1], start: index + 1, end: index + 1, ollama: false };
        if (current) {
            current.end = index + 1;
            if (OLLAMA_PATTERNS.some((p) => p.test(line))) current.ollama = true;
        }
        if (current && /^\s*!macroend/i.test(line)) { macros.push(current); current = null; }
    });
    const ollamaLines = [];
    lines.forEach((line, index) => {
        if (/^\s*;/.test(line)) return; // commentaire NSIS
        if (OLLAMA_PATTERNS.some((p) => p.test(line))) ollamaLines.push({ line: index + 1, text: line.trim().slice(0, 140) });
    });
    const customPages = lines.filter((l) => /^\s*Page\s+custom\b/i.test(l) || /nsDialogs::Create/i.test(l)).length;
    return {
        macros,
        ollamaMacros: macros.filter((m) => m.ollama).map((m) => m.name),
        otherMacros: macros.filter((m) => !m.ollama).map((m) => m.name),
        ollamaLines,
        customPages,
        hasOllama: ollamaLines.length > 0
    };
}

module.exports = { analyzeNsh };

if (require.main === module) {
    const file = path.resolve(process.argv[2] || path.join("build", "installer.nsh"));
    if (!fs.existsSync(file)) {
        console.error(`Fichier introuvable : ${file}`);
        process.exit(2);
    }
    const result = analyzeNsh(fs.readFileSync(file, "utf8"));
    console.log(`Audit de ${file}`);
    console.log(`  macros : ${result.macros.map((m) => m.name).join(", ") || "(aucune)"}`);
    console.log(`  pages personnalisées / nsDialogs : ${result.customPages}`);
    if (result.hasOllama) {
        console.log(`  RÉFÉRENCES À OLLAMA : ${result.ollamaLines.length} ligne(s)`);
        result.ollamaLines.slice(0, 15).forEach((l) => console.log(`    ligne ${l.line} : ${l.text}`));
        console.log(`  macros liées à Ollama (à abandonner) : ${result.ollamaMacros.join(", ") || "(aucune macro, lignes isolées)"}`);
    } else {
        console.log("  aucune référence à Ollama.");
    }
    if (result.otherMacros.length) {
        console.log(`  macros NON liées à Ollama (à recopier dans installer/hare-installer.nsh si vous les voulez) : ${result.otherMacros.join(", ")}`);
    }
    process.exit(result.hasOllama ? 1 : 0);
}
