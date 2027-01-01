'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const s = require('../security.js');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const panel = (id, url = 'https://example.com') => ({ type: 'panel', id, url });

test('protocoles externes', () => {
    for (const u of ['https://a.fr', 'http://a.fr', 'mailto:a@b.fr']) assert.ok(s.isExternalAllowed(u), u);
    for (const u of ['file:///C:/x.exe', 'javascript:alert(1)', 'data:text/html,x', 'ms-msdt:/id', 'smb://h/s', '\\\\h\\s', ''])
        assert.ok(!s.isExternalAllowed(u), u);
});

test('pages internes : pas de traversée de dossier', () => {
    assert.ok(s.isAppFileUrl(pathToFileURL(path.join(root, 'home.html')).href, root));
    assert.ok(!s.isAppFileUrl(pathToFileURL(root).href + '/../x.html', root));
    assert.ok(!s.isAppFileUrl('file:///etc/passwd', root));
});

test('permissions refusées par défaut', () => {
    assert.equal(s.permissionPolicy('media'), 'prompt');
    for (const p of ['usb', 'serial', 'hid', 'openExternal', 'midiSysex', 'inconnue']) assert.equal(s.permissionPolicy(p), 'deny', p);
});

test('fichiers dangereux', () => {
    for (const f of ['a.exe', 'a.pdf.EXE', 'a.exe. ', 'a.ps1', 'a.AppImage', 'script']) assert.ok(s.isDangerousFile(f), f);
    assert.ok(!s.isDangerousFile('rapport.pdf'));
});

test('dispositions invalides rejetées', () => {
    const split = (first, second, extra) => ({ type: 'split', direction: 'vertical', ratio: 0.5, first, second, ...extra });
    let deep = panel('panel1');
    for (let i = 2; i < 40; i++) deep = split(deep, panel(`panel${i}`));
    for (const bad of [null, [], {}, { type: 'x' }, split(panel('panel1'), null), split(panel('panel1'), panel('panel1')),
        split(panel('panel1'), panel('panel2'), { ratio: '0.5' }), deep]) {
        assert.throws(() => s.validateLayout(bad, root), /Disposition invalide/);
    }
});

test('URL dangereuses neutralisées à l’import', () => {
    for (const u of ['file:///etc/passwd', 'data:text/html,x', 'javascript:alert(1)'])
        assert.equal(s.validateLayout(panel('panel1', u), root).url, '');
});

// Contrôles statiques : ils ne remplacent pas un essai dans Electron.
test('importation : validation avant destruction', () => {
    const main = read('main.js');
    assert.equal(main.match(/security\.validateLayout\(JSON\.parse/g).length, 2);
});
test('aucune ouverture automatique des téléchargements', () => {
    assert.equal(read('main.js').match(/shell\.openPath\(/g).length, 1);
});
test('historique et réponses IA sans HTML brut', () => {
    assert.doesNotMatch(read('history.html'), /\$\{[^}]*item\??\.(title|url)/);
    assert.doesNotMatch(read('index.html'), /ai-message\">\$\{response\}|>\$\{item\.(url|username)\}/);
});

test('rendu Markdown : HTML malveillant échappé', () => {
    const src = read('index.html');
    const start = src.indexOf('function renderAiMarkdown');
    const fn = src.slice(start, src.indexOf('return html;', start)) + 'return html; }';
    const render = new Function(`${fn}; return renderAiMarkdown;`)();
    const out = render('<img src=x onerror=alert(1)>\n| <script>x</script> |\n**<svg onload=1>**');
    assert.doesNotMatch(out, /<(img|script|svg)/i);
});

test('téléchargements : fichier vérifié avant ouverture, fenêtre détruite avec le navigateur', () => {
    const main = read('main.js');
    assert.equal(main.match(/!isFileAvailable\(entry\.path\)/g).length, 3);
    assert.match(main, /downloadsWindow\.destroy\(\)/);
    assert.match(main, /clearInterval\(availabilityTimer\)/);
    assert.match(read('downloads.html'), /button\.disabled = disabled/);
});

test('téléchargements : premier plan sans alwaysOnTop permanent', () => {
    const main = read('main.js');
    const start = main.indexOf("ipcMain.on('open-downloads-window'");
    const opening = main.slice(start, main.indexOf("thisWindow.on('closed'", start));
    assert.equal(opening.match(/bringWindowToFront\(/g).length, 2);
    assert.doesNotMatch(opening, /alwaysOnTop: true|parent:/);
    assert.match(main, /raiseAfterSaveDialog\(\);\n\s*entry\.state|raiseAfterSaveDialog\(\);\r\n\s*entry\.state/);
});

test('téléchargements : liste envoyée au chargement, toutes les sessions suivies', () => {
    const main = read('main.js');
    assert.match(main, /thisWindow\.webContents\.on\('did-finish-load', updateDownloadsWindowContent\)/);
    assert.match(main, /app\.on\('session-created', prepareSession\)/);
});
