# Hare Browser

**[📥 Latest Release (v1.0.5)](https://github.com/franquette-lab/hare-browser/releases/)** • **[📦 Download on SourceForge](https://sourceforge.net/projects/hare-browser/)** • **[🐧 Install on Snap Store](https://snapcraft.io/hare-browser)** • **[📄 MIT License](LICENSE)**

**Hare Browser** is a privacy-focused multi-tile web browser for Windows, macOS, and Linux, featuring split-view workspaces, a floating navigation bar, built-in ad/tracker blocking, and a local AI assistant powered by [Ollama](https://ollama.com).

---

## ✨ Features

- **Multi-Tile Mosaic Workspace:** Horizontal and vertical split views for side-by-side browsing.
- **Floating Navigation Bar & Session Management:** Clean per-tile controls with save/restore capabilities.
- **Local AI Assistant & Privacy:** Private browsing with integrated Ollama and ad/tracker blocking.
- **Smart Bookmarks & Themes:** Light and dark theme support with organized bookmarks.

---

## 📥 Download & Installation

Get official installers via **[GitHub Releases](https://github.com/franquette-lab/hare-browser/releases/)**, **[SourceForge](https://sourceforge.net/projects/hare-browser/)**, or the **[Snap Store](https://snapcraft.io/hare-browser)**:

- **Windows (x64):** Download `Hare-Browser-Setup-1.0.5.exe` and run the installer.
- **macOS (Apple Silicon & Intel):** Download `Hare-Browser-1.0.5-arm64.dmg` (M1–M4) or `Hare-Browser-1.0.5-x64.dmg` (Intel), drag to Applications, and on first launch **Right-click → Open** (to bypass Gatekeeper).
- **Linux (Snap Store):** Install directly on Ubuntu and Snap-enabled distributions with:
  ```bash
  sudo snap install hare-browser
  ```
- **Linux (Debian/Ubuntu/Mint):** Install via terminal with `sudo apt install ./Hare-Browser-1.0.5-amd64.deb`.
- **Linux (AppImage):** Make executable (`chmod +x Hare-Browser-1.0.5-x86_64.AppImage`) and run *(on Fedora/RHEL, install FUSE 2 first: `sudo dnf install fuse fuse-libs`)*.

---

## 🤖 Local AI & Development

- **Ollama Setup:** Hare Browser can automatically download, install, and start Ollama locally (`http://127.0.0.1:11434`) on Windows, macOS, and Linux without requiring `sudo`, or connect to an existing local instance.
- **Build from Source:** Requires Node.js 22+ and npm (`git clone https://github.com`, `npm install`, `npm start`).

---

## 📄 License

Licensed under the **MIT License** — see the [LICENSE](LICENSE) file for details.
