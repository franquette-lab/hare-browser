; =============================================================================
; Hare Browser - extensions NSIS (référencées par package.json > build.nsis.include)
;
; Ce fichier est VERSIONNÉ (contrairement à l'ancien build/installer.nsh, ignoré par git).
;
; Il ne contient volontairement AUCUNE étape Ollama : l'installation d'Ollama et le téléchargement du modèle IA
; se font désormais depuis l'assistant IA de Hare Browser (volet « Assistant IA »), avec accord explicite de
; l'utilisateur, vérification de la signature de l'installateur d'Ollama et progression visible.
;
; Tout le reste de l'installateur est géré par electron-builder via package.json > build.nsis :
;   - choix du répertoire d'installation (allowToChangeInstallationDirectory)
;   - raccourcis bureau / menu Démarrer (createDesktopShortcut / createStartMenuShortcut)
;   - installation pour tous les utilisateurs (perMachine)
;   - désinstallation
;   - lancement de Hare Browser à la fin de l'installation (runAfterFinish)
;
; Si une personnalisation NSIS non liée à Ollama devient nécessaire, l'ajouter ici (macros customHeader,
; customInit, customInstall, customUnInstall... documentées par electron-builder).
; =============================================================================
