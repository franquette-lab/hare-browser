"use strict";
// Premier plan de la fenêtre Téléchargements, avec un vrai gestionnaire de fenêtres (Linux : openbox, xdotool).
//   xvfb-run -a sh -c 'openbox & sleep 1; npx electron --no-sandbox smoke-downloads-focus.js'
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { execFileSync } = require("child_process");
const { app, BrowserWindow, dialog } = require("electron");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hare-focus-"));
app.setPath("userData", path.join(tmp, "profile"));
app.setPath("downloads", tmp);
dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await sleep(50); } return null; };
const x = (...args) => { try { return execFileSync("xdotool", args, { encoding: "utf8" }).trim(); } catch { return ""; } };
const xid = (w) => String(w.getNativeWindowHandle().readUInt32LE(0));
const active = (w) => x("getactivewindow") === xid(w);
let failures = 0, total = 0;
const check = (name, ok) => { total++; if (!ok) failures++; console.log(`SMOKE ${ok ? "PASS" : "FAIL"} - ${name}`); };
setTimeout(() => { console.log("SMOKE FAIL - délai global"); app.exit(1); }, 90000);

(async () => {
    const server = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/pdf", "Content-Disposition": 'attachment; filename="essai.pdf"' });
        res.end(Buffer.alloc(2000));
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));

    require("./main.js");
    await app.whenReady();
    const main = await until(() => BrowserWindow.getAllWindows().find((w) => /index\.html/.test(w.webContents.getURL())), 20000);
    await sleep(3000);
    const dl = () => BrowserWindow.getAllWindows().find((w) => /downloads\.html/.test(w.webContents.getURL()));
    const tile = main.getBrowserViews().find((v) => /\.html|^http/.test(v.webContents.getURL()) && !v.webContents.getURL().startsWith("data:"));
    const request = () => require("electron").ipcMain.emit("open-downloads-window");

    // Téléchargement avec la vraie boîte « Enregistrer sous », rattachée à la fenêtre principale.
    tile.webContents.downloadURL(`http://127.0.0.1:${server.address().port}/essai.pdf`);
    // La boîte GTK porte l'URL comme titre : c'est la fenêtre qui n'est ni le navigateur ni la liste.
    const dialogId = await until(() => x("search", "--name", "essai\\.pdf$").split("\n")[0]);
    check("1. boîte d’enregistrement affichée", !!dialogId);
    await sleep(2000);
    x("windowactivate", "--sync", dialogId);
    x("key", "alt+s");
    check("1b. boîte validée, fichier enregistré", !!(await until(() => fs.existsSync(path.join(tmp, "essai.pdf")) || fs.existsSync(path.join(os.homedir(), "Downloads", "essai.pdf")), 4000)));
    await sleep(2500);
    check("2. après l’enregistrement, Téléchargements est au premier plan", !!dl() && active(dl()));

    x("windowactivate", "--sync", xid(main));
    check("3. retour à Hare Browser possible", !!(await until(() => active(main), 3000)));
    request();
    check("4. nouvelle demande : fenêtre ramenée devant", !!(await until(() => active(dl()), 3000)));

    dl().minimize(); await sleep(700);
    request();
    check("5. fenêtre réduite restaurée et active", !!(await until(() => !dl().isMinimized() && active(dl()), 3000)));
    await sleep(2000);
    check("6. pas de « toujours au-dessus » permanent", !dl().isAlwaysOnTop() && !main.isAlwaysOnTop());

    dl().close(); await sleep(500);
    main.focus(); await sleep(300);
    request();
    check("7. réouverture au premier plan", !!(await until(() => dl() && active(dl()), 4000)));

    const win = dl();
    app.on("will-quit", () => {
        check("8. fermeture automatique avec le navigateur", win.isDestroyed());
        console.log(`SMOKE RESULT ${total - failures}/${total}`);
        if (failures) app.exit(1);
    });
    main.close();
})().catch((e) => { console.error(e); app.exit(1); });
