"use strict";
/**
 * Journal de démarrage : trace les échecs de chargement de modules (utile pour diagnostiquer un module natif
 * manquant), SANS signaler les dépendances OPTIONNELLES que certaines bibliothèques tentent de charger dans un
 * try/catch. Exemple : follow-redirects essaie `require("debug")` (peerDependency optionnelle) et s'en passe très bien ;
 * la journaliser comme une erreur était un faux positif (« module debug introuvable dans app.asar »).
 */
const EXPECTED_OPTIONAL_REQUIRES = Object.freeze([
    { request: "debug", parentPattern: /[\\/]node_modules[\\/]follow-redirects[\\/]/ }
]);

function isExpectedOptionalRequireFailure(request, parentFilename, error) {
    if (!error || error.code !== "MODULE_NOT_FOUND") return false; // une autre erreur (ex. SyntaxError) reste signalée
    if (typeof parentFilename !== "string") return false;
    return EXPECTED_OPTIONAL_REQUIRES.some((e) => e.request === request && e.parentPattern.test(parentFilename));
}

/** Installe le crochet sur `ModuleClass._load` ; retourne une fonction qui le retire (utile aux tests). */
function installModuleLoadLogger(ModuleClass, onFailure) {
    const original = ModuleClass._load;
    ModuleClass._load = function (request, parent) {
        try {
            return original.apply(this, arguments);
        } catch (error) {
            if (!isExpectedOptionalRequireFailure(request, parent && parent.filename, error)) onFailure(request, parent, error);
            throw error;
        }
    };
    return () => { ModuleClass._load = original; };
}

module.exports = { isExpectedOptionalRequireFailure, installModuleLoadLogger, EXPECTED_OPTIONAL_REQUIRES };
