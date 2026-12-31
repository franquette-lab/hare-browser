# Hare Browser — paquet Snap (core24)

Ce document décrit **comment construire** le Snap de Hare Browser 1.0.4, **comment le valider sous Fedora**, et les **limites du confinement**.
Le Snap n'est jamais publié automatiquement : la publication reste une action manuelle (voir « Publication »).

## 1. Pourquoi l'ancien Snap était défectueux

Le dépôt n'avait aucune configuration Snap : `electron-builder` 26.15.3 est donc retombé sur son mode historique
(`core20` + `gnome-3-28-1804` + « modèle » `snap-template-electron-4.0-2-amd64.tar.7z`).

| Symptôme observé sous Fedora | Cause |
|---|---|
| Scripts `desktop-init.sh`, `desktop-common.sh`, `desktop-gnome-specific.sh` absents ; archive `…amd64.tar` embarquée non extraite | **Défaut d'electron-builder 26.15.3** : `downloadBuilderToolset` n'extrait que la couche `.7z` ; il en sort un `.tar` que personne ne dé-tare, et `mksquashfs` l'empaquette tel quel. Reproduit à l'identique. |
| Bibliothèques GTK introuvables (`LD_LIBRARY_PATH`), polices monospace (`FONTCONFIG_*`), erreurs Mesa (`LIBGL_DRIVERS_PATH`), GdkPixbuf (`GDK_PIXBUF_MODULE_FILE`), Adwaita/GSettings (`XDG_DATA_DIRS`), `XKB_CONFIG_ROOT` | Ce sont **exactement les variables posées par les scripts absents**. Une seule cause racine. |
| `debug` introuvable dans `app.asar` | **Faux positif.** `follow-redirects` déclare `debug` comme dépendance *optionnelle* et gère son absence. C'est le crochet de diagnostic de Hare (`Module._load`) qui la journalisait comme une erreur. Corrigé dans `startup-log-filter.js` ; aucune dépendance ajoutée. |

## 2. Configuration retenue

`package.json › build.snapcraft` : base **core24**, extension **gnome** (runtime `gnome-46-2404`, Mesa `mesa-2404`), confinement **strict**,
construction dans un conteneur **LXD** (reproductible ; l'extension `gnome` est incompatible avec le mode « destructive »).

Electron 44.7.0 est pris en charge (electron-builder exige Electron ≥ 28 pour core24).

Plugs déclarés : `browser-support`, `network`, `home`, `audio-playback`, `audio-record`, `camera`, `cups-control`, `password-manager-service`
(l'extension ajoute `desktop`, `desktop-legacy`, `gsettings`, `opengl`, `wayland`, `x11`).

**Bac à sable Chromium** : le Snap lance `app/hare-browser --no-sandbox`. Raison : `browser-support` avec `allow-sandbox: true` est refusé à la connexion
**et** à l'auto-connexion par la déclaration de base de snapd sans approbation du Snap Store ; sans cela l'application ne démarrerait pas. Le confinement Snap
(AppArmor/seccomp) joue alors le rôle de bac à sable. Pour retrouver le bac à sable Chromium, il faut demander l'approbation du Store puis passer à
`{ "browser-sandbox": { "interface": "browser-support", "allow-sandbox": true } }`.

## 3. Construire sous Ubuntu (22.04 ou 24.04)

```bash
sudo apt update && sudo apt install -y squashfs-tools
# Node.js 20 ou plus récent est requis (ex. NodeSource ou nvm : le paquet « nodejs » d'Ubuntu 22.04 est trop ancien)
sudo snap install snapcraft --classic
sudo snap install lxd && sudo lxd init --auto
sudo usermod -aG lxd "$USER" && newgrp lxd

git clone <dépôt> hare-browser && cd hare-browser   # puis appliquer les patchs
npm ci
npm run dist:snap                                    # → dist/Hare-Browser-1.0.4-amd64.snap
npm run check:snap -- dist/Hare-Browser-1.0.4-amd64.snap
```

Le `build/icon.png` (ignoré par git) doit exister sur la machine de construction.
Variante Multipass : `npx electron-builder --linux snap -c.snapcraft.core24.useLXD=false -c.snapcraft.core24.useMultipass=true`.
`npm run dist:linux` (AppImage + deb) est inchangé.

`npm run check:snap` vérifie le contenu du paquet : base, confinement, plugs, chaîne de commande GNOME / GPU, absence d'archive de modèle non extraite,
binaire Electron, `app.asar` (fichiers, **dépendances de production y compris transitives**), module natif du trousseau, polices, bibliothèques. Ce sont des
contrôles **statiques** : ils ne remplacent pas le test réel ci-dessous.

## 4. Valider sous Fedora (VirtualBox ou machine réelle)

```bash
# 0. snapd sur Fedora
sudo dnf install -y snapd && sudo ln -s /var/lib/snapd/snap /snap     # puis fermer / rouvrir la session
snap debug confinement          # Fedora n'a pas AppArmor : « partial » est normal

# 1. Installer le paquet local (installe aussi gnome-46-2404 et mesa-2404 s'ils manquent)
sudo snap install --dangerous ./Hare-Browser-1.0.4-amd64.snap
snap connections hare-browser   # vérifier gnome-46-2404, gpu-2404, gtk-3-themes... « connectés »
sudo snap install gnome-46-2404 mesa-2404          # seulement si un contenu manque

# 2. Plugs non auto-connectés (au choix) : trousseau, caméra, micro, impression
sudo snap connect hare-browser:password-manager-service
sudo snap connect hare-browser:camera
sudo snap connect hare-browser:audio-record
sudo snap connect hare-browser:cups-control

# 3. Lancer — AUCUNE variable à définir à la main
snap run hare-browser
```

À constater dans le terminal et à l'écran :
- aucune erreur `desktop-init.sh`, `libgtk-3.so.0: cannot open shared object file`, `LIBGL_DRIVERS_PATH`, `GdkPixbuf`, `Adwaita`, `GSettings` ;
- aucun message `debug` ;
- interface en **police proportionnelle** (pas de monospace).

Diagnostics ciblés :
```bash
snap run --shell hare-browser -c 'fc-match sans-serif; fc-match system-ui; echo $SNAP_DESKTOP_RUNTIME'
snap run --shell hare-browser -c 'ls $SNAP/gnome-platform | head'
ls ~/snap/hare-browser/current/.config/hare-browser/        # ollama-hare.log, ollama-serve.log
```

Assistant IA (à tester dans cet ordre) :
1. Ouvrir le volet Assistant IA → « Installer Ollama » → confirmer → progression → annuler puis recommencer (la reprise doit se faire) ;
2. « Télécharger le modèle IA » → progression → « Assistant IA prêt » → poser une question ;
3. Variante : lancer d'abord Ollama sur l'hôte (`ollama serve`) — Hare doit le détecter sans rien installer.

À vérifier aussi : où atterrissent les fichiers téléchargés depuis une page web (Hare ne fixe pas de dossier : Electron utilise le dossier « Téléchargements »
dérivé de `HOME`, qui vaut `~/snap/hare-browser/<révision>` dans un Snap).

## 5. Limites du confinement Snap (à connaître)

- **`HOME` = `~/snap/hare-browser/<révision>`** : Ollama installé par Hare (`~/.local`) et ses modèles (`~/.ollama`) vivent dans ce dossier, **copié à chaque nouvelle
  révision** du Snap (donc ~1 Go de plus par mise à jour). Alternative : utiliser un Ollama installé sur l'hôte.
- Un Ollama **déjà démarré sur l'hôte** (`127.0.0.1:11434`) est détecté (plug `network`). Un binaire Ollama installé sur l'hôte mais **arrêté** est invisible depuis le Snap
  (le Snap voit son propre système de fichiers) : Hare proposera alors d'installer sa propre copie.
- `OLLAMA_HOST` est respecté s'il est transmis au Snap.
- L'installation d'Ollama sous Linux n'est **pas** vérifiée par signature (contrairement à Windows).
- `password-manager-service` n'est pas auto-connecté : sans lui, le coffre de mots de passe est désactivé (Hare continue de fonctionner).
- `camera`, `audio-record`, `cups-control` (impression) : non auto-connectés.
- Sur Fedora, snapd n'a pas AppArmor : confinement partiel.

## 6. Publication (manuelle)

Rien n'est publié automatiquement. Après validation sous Fedora : `snapcraft upload --release=edge dist/Hare-Browser-1.0.4-amd64.snap`.
Le canal **stable** ne doit pas être modifié avant des tests concluants. Le premier envoi avec ces plugs peut être soumis à une revue manuelle du Store.
