'use strict';
// Règles de sécurité pures (sans Electron), couvertes par tests/security.test.js.
const path = require('path');
const { pathToFileURL } = require('url');

function parse(url) {
    try { return new URL(String(url)); } catch { return null; }
}

function isWebUrl(url) {
    const u = parse(url);
    return !!u && (u.protocol === 'http:' || u.protocol === 'https:');
}

function isExternalAllowed(url) {
    const u = parse(url);
    return !!u && ['http:', 'https:', 'mailto:'].includes(u.protocol);
}

// Page HTML livrée avec l'application (file: situé dans le dossier de l'application).
function isAppFileUrl(url, appDir) {
    const u = parse(url);
    if (!u || u.protocol !== 'file:' || u.host) return false;
    return u.pathname.startsWith(pathToFileURL(appDir + path.sep).pathname);
}

const PROMPT_PERMISSIONS = new Set(['media', 'geolocation', 'notifications', 'clipboard-read']);
const ALLOWED_PERMISSIONS = new Set(['fullscreen', 'clipboard-sanitized-write', 'pointerLock']);

function permissionPolicy(permission) {
    if (ALLOWED_PERMISSIONS.has(permission)) return 'allow';
    return PROMPT_PERMISSIONS.has(permission) ? 'prompt' : 'deny';
}

const DANGEROUS_EXTENSIONS = new Set(('exe msi msix appx bat cmd com scr pif cpl vbs vbe js jse wsf wsh hta ps1 psm1 ' +
    'reg lnk url jar sh bash run bin appimage deb rpm snap flatpakref desktop py pl iso img docm xlsm pptm')
    .split(' '));

function isDangerousFile(filename) {
    // Windows ignore les points et espaces finaux : "a.exe. " reste exécutable.
    const ext = path.extname(String(filename).replace(/[. ]+$/, '')).slice(1).toLowerCase();
    return !ext || DANGEROUS_EXTENSIONS.has(ext);
}

const LAYOUT_LIMITS = { bytes: 1024 * 1024, depth: 32, panels: 32, url: 8192 };

// Retourne une copie nettoyée de l'arbre, ou lève une erreur. Ne modifie rien.
function validateLayout(input, appDir) {
    let panels = 0;
    const ids = new Set();
    const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
    const fail = (why) => { throw new Error(`Disposition invalide : ${why}`); };
    const checkUrl = (value) => {
        if (value === undefined || value === null || value === '') return '';
        if (typeof value !== 'string' || value.length > LAYOUT_LIMITS.url) fail('URL');
        if (isWebUrl(value) || value === 'about:blank' || isAppFileUrl(value, appDir)) return value;
        return ''; // data:, file: externe, javascript:… : la tuile ouvrira l'accueil
    };

    function visit(node, depth) {
        if (!isObject(node) || depth > LAYOUT_LIMITS.depth) fail('structure');
        if (node.type === 'split') {
            if (node.direction !== 'vertical' && node.direction !== 'horizontal') fail('direction');
            const ratio = node.ratio === undefined ? 0.5 : node.ratio;
            if (!Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) fail('ratio');
            return { type: 'split', direction: node.direction, ratio,
                first: visit(node.first, depth + 1), second: visit(node.second, depth + 1) };
        }
        if (node.type !== 'panel') fail('type');
        if (++panels > LAYOUT_LIMITS.panels) fail('trop de panneaux');
        if (typeof node.id !== 'string' || !/^panel\d{1,9}$/.test(node.id) || ids.has(node.id)) fail('identifiant');
        ids.add(node.id);
        const clean = { type: 'panel', id: node.id, url: checkUrl(node.url), realUrl: checkUrl(node.realUrl),
            isPrivate: node.isPrivate === true,
            containerId: typeof node.containerId === 'string' ? node.containerId : null,
            readerModeActive: node.readerModeActive === true,
            readerModeUrl: checkUrl(node.readerModeUrl),
            readerModePreferences: isObject(node.readerModePreferences) ? node.readerModePreferences : undefined };
        if (typeof node.floatingNavigationVisible === 'boolean') clean.floatingNavigationVisible = node.floatingNavigationVisible;
        for (const key of ['floatingNavigationWidth', 'floatingNavigationHeight', 'floatingNavigationX', 'floatingNavigationY']) {
            if (Number.isFinite(node[key])) clean[key] = node[key];
        }
        return clean;
    }
    return visit(input, 0);
}

module.exports = {
    isWebUrl, isExternalAllowed, isAppFileUrl, permissionPolicy, isDangerousFile,
    validateLayout, LAYOUT_LIMITS
};
