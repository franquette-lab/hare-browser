"use strict";
// Essai Electron réel du gestionnaire de téléchargements : vrai main.js, vrai downloads.html, serveur local.
//   Linux sans écran : xvfb-run -a npx electron --no-sandbox smoke-downloads.js
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { app, BrowserWindow, session, shell } = require("electron");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hare-dl-"));
app.setPath("userData", path.join(tmp, "profile"));
const opened = [];
shell.openPath = async (p) => { opened.push(p); return ""; };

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
    await sleep(800);
    const stored = fs.readFileSync(path.join(app.getPath("userData"), "downloads.json"), "utf8");
    check("6. historique écrit sur disque, sans le téléchargement privé", stored.includes("rapide.pdf") && !stored.includes("prive.pdf"));

    check("7. aucun fichier ouvert automatiquement", opened.length === 0);
    await dlWindow()?.webContents.executeJavaScript("[...document.querySelectorAll('.item')].find((i) => i.innerText.includes('rapide.pdf')).querySelector('button').click()");
    check("8. « Ouvrir » ouvre le fichier sur demande", !!(await until(() => opened.some((p) => p.endsWith("rapide.pdf")), 3000)));

    console.log(`SMOKE RESULT ${8 - failures}/8`);
    app.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); app.exit(1); });
