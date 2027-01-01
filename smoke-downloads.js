"use strict";
// Essai Electron réel du gestionnaire de téléchargements : vrai main.js, vrai downloads.html, serveur local.
//   Linux sans écran : xvfb-run -a npx electron --no-sandbox smoke-downloads.js
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { app, BrowserWindow, session, shell, dialog } = require("electron");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hare-dl-"));
app.setPath("userData", path.join(tmp, "profile"));
const opened = [];
shell.openPath = async (p) => { opened.push(p); return ""; };
const shown = [];
shell.showItemInFolder = (p) => shown.push(p);
// Répond « Quitter » à la confirmation de fermeture.
dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await sleep(50); } return null; };
let failures = 0;
const check = (name, ok) => { if (!ok) failures++; console.log(`SMOKE ${ok ? "PASS" : "FAIL"} - ${name}`); };
setTimeout(() => { console.log("SMOKE FAIL - délai global"); app.exit(1); }, 90000);

(async () => {
    let finishSlow;
    const server = http.createServer((req, res) => {
        const name = req.url.slice(1);
        res.writeHead(200, { "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="${name}"`, "Content-Length": 2000 });
        res.write(Buffer.alloc(1000));
        if (name === "lent.pdf") finishSlow = () => res.end(Buffer.alloc(1000));
        else res.end(Buffer.alloc(1000));
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const url = (name) => `http://127.0.0.1:${server.address().port}/${name}`;
    // Évite la boîte « Enregistrer sous » pendant l'essai.
    app.on("session-created", (s) => s.on("will-download", (_e, item) => item.setSavePath(path.join(tmp, item.getFilename()))));
    app.whenReady().then(() => session.defaultSession.on("will-download", (_e, item) => item.setSavePath(path.join(tmp, item.getFilename()))));

    require("./main.js");
    await app.whenReady();
    const main = await until(() => BrowserWindow.getAllWindows().find((w) => /index\.html/.test(w.webContents.getURL())), 20000);
    if (!main) { check("fenêtre principale", false); return app.exit(1); }
    await sleep(2500);

    const dlWindow = () => BrowserWindow.getAllWindows().find((w) => /downloads\.html/.test(w.webContents.getURL()));
    const text = async () => { const w = dlWindow(); return w && !w.webContents.isLoading() ? w.webContents.executeJavaScript("document.getElementById('list').innerText") : ""; };
    const shows = (needle, ms) => until(async () => (await text()).includes(needle), ms);
    const tile = main.getBrowserViews().find((v) => /\.html|^http/.test(v.webContents.getURL()) && !v.webContents.getURL().startsWith("data:"));

    tile.webContents.downloadURL(url("lent.pdf"));
    check("1. PDF visible pendant le téléchargement", !!(await shows("lent.pdf")));
    finishSlow?.();
    await sleep(1000);
    check("2. PDF toujours visible une fois terminé", (await text()).includes("lent.pdf"));

    dlWindow()?.close(); await sleep(500);
    tile.webContents.downloadURL(url("rapide.pdf"));
    check("3. PDF instantané visible à l'ouverture de la fenêtre", !!(await shows("rapide.pdf")));

    dlWindow()?.close(); await sleep(500);
    require("electron").ipcMain.emit("open-downloads-window");
    check("4. historique visible à la réouverture manuelle", !!(await shows("rapide.pdf")));

    const priv = session.fromPartition("incognito_panel_essai", { cache: false });
    const hidden = new BrowserWindow({ show: false, webPreferences: { session: priv } });
    hidden.webContents.downloadURL(url("prive.pdf"));
    check("5. session privée quelconque prise en compte", !!(await shows("prive.pdf")));
    await sleep(500);
    hidden.destroy();
    await sleep(300);
    const stored = fs.readFileSync(path.join(app.getPath("userData"), "downloads.json"), "utf8");
    check("6. historique écrit sur disque, sans le téléchargement privé", stored.includes("rapide.pdf") && !stored.includes("prive.pdf"));

    check("7. aucun fichier ouvert automatiquement", opened.length === 0);
    await dlWindow()?.webContents.executeJavaScript("[...document.querySelectorAll('.item')].find((i) => i.innerText.includes('rapide.pdf')).querySelector('button').click()");
    check("8. « Ouvrir » ouvre le fichier sur demande", !!(await until(() => opened.some((p) => p.endsWith("rapide.pdf")), 3000)));

    const run = (js) => dlWindow().webContents.executeJavaScript(js);
    const item = (name) => `[...document.querySelectorAll('.item')].find((i) => i.innerText.includes('${name}'))`;
    // Boutons d'une entrée : « Ouvrir », « Ouvrir le dossier », « ✕ ».
    const states = (name) => run(`[...${item(name)}.querySelectorAll('button')].map((b) => b.disabled).join()`);
    const click = (name, index) => run(`${item(name)}.querySelectorAll('button')[${index}].click()`);

    await click("rapide.pdf", 1);
    check("9. fichier présent : boutons actifs, dossier affiché", await states("rapide.pdf") === "false,false,false" && !!(await until(() => shown.length === 1, 3000)));

    fs.unlinkSync(path.join(tmp, "rapide.pdf"));
    check("10. suppression détectée fenêtre ouverte", !!(await until(async () => await states("rapide.pdf") === "true,true,false", 5000)));
    check("11. message « Fichier introuvable » affiché", /introuvable|not found/i.test(await run(`${item("rapide.pdf")}.innerText`)));
    const before = opened.length + shown.length;
    await run("window.downloadsApi.openFile(2); window.downloadsApi.openFolder(2)");
    await sleep(500);
    check("12. ouverture refusée pour un fichier disparu", opened.length + shown.length === before);

    dlWindow().close(); await sleep(500);
    check("13. fermer Téléchargements laisse Hare ouvert", !main.isDestroyed() && !dlWindow());
    require("electron").ipcMain.emit("open-downloads-window");
    check("14. réouverture : entrée conservée et boutons grisés", !!(await shows("rapide.pdf")) && await states("rapide.pdf") === "true,true,false");
    await click("rapide.pdf", 2);
    check("15. retrait manuel possible", !!(await until(async () => !(await text()).includes("rapide.pdf"), 3000)));

    tile.webContents.downloadURL(url("lent.pdf"));
    await shows("lent.pdf");
    await sleep(500);
    const downloads = dlWindow();
    const stuck = setTimeout(() => {
        check("16. l’application s’arrête avec la fenêtre principale", false);
        app.exit(1);
    }, 10000);
    app.on("will-quit", () => {
        clearTimeout(stuck);
        check("16. l’application s’arrête avec la fenêtre principale", true);
        check("17. fenêtre Téléchargements détruite", downloads.isDestroyed() && BrowserWindow.getAllWindows().length === 0);
        const saved = JSON.parse(fs.readFileSync(path.join(app.getPath("userData"), "downloads.json"), "utf8"));
        check("18. téléchargement en cours conservé comme interrompu", saved.some((e) => e.state === "interrupted"));
        console.log(`SMOKE RESULT ${18 - failures}/18`);
        if (failures) app.exit(1);
    });
    main.close();
})().catch((e) => { console.error(e); app.exit(1); });
