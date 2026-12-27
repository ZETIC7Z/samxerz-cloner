# SamXerz Cloner — 3-in-1 Unified Website Cloner Hub

**SamXerz Cloner** is a local, 3-in-1 website cloning platform built on top of **ZE-Uncage** that unifies three distinct cloning engines inside one web interface, adds full **React / Framer / Webflow / SPA** dynamic rendering support, and runs an automatic **Watermark & Template Badge Sanitizer** across every export.

---

## ✨ Key Features

- **3-in-1 Unified Web UI (`http://localhost:3000`):** Switch seamlessly between all three engines from a single navigation bar:
  1. **ZE-Uncage (`/`)** — Pure static HTML/CSS/JS + full Playwright hydrated SPA/Webflow/Framer asset pipeline with instant offline preview and ZIP export.
  2. **JCodesMore (`/jcodesmore`)** — Next.js App Router + Tailwind + Playwright DOM/asset extraction workflow.
  3. **Ogabriel (`/ogabriel`)** — Vite/Next.js automated capture + visual/DOM pipeline.
- **Upgraded React & Dynamic SPA Support:** Uses Playwright Chromium + Stealth to hydrate JS-heavy sites (Framer, Webflow, Next.js, Vite), capture runtime fonts, bundled scripts, media, and scroll/hover animations (`data-w-id`, GSAP, CSS keyframes).
- **Automatic Watermark & Template Badge Cleaner:** Permanently strips `Made in Framer`, `Made in Webflow`, `Buy now`, `More Templates`, `Remix`, and Wix/Squarespace promotional badges—removing both DOM nodes and their injector scripts/CSS.
- **Non-Destructive Rebranding Ready:** Preserves original layout structure, CSS rules, typography, and motion hooks so cloned sites can be rebranded in place without breaking animations.

---

## 🚀 Prerequisites

- **Node.js** `>= 22.13.0` (LTS recommended)
- **npm** (bundled with Node.js)
- **Playwright Chromium** (installed once via `npx playwright install chromium`)

---

## 🛠️ Installation & Setup

1. **Clone the repository:**
   ```bash
   git clone https://github.com/ZETIC7Z/samxerz-cloner.git
   cd samxerz-cloner
   ```

2. **Install dependencies:**
   ```bash
   npm install
   ```

3. **Install Playwright's Chromium browser:**
   ```bash
   npx playwright install chromium
   ```

---

## 💻 How to Run

### Option 1: Launch the 3-in-1 Web Hub (Recommended)
Starts the unified web dashboard on `http://localhost:3000`:
```bash
npm start
# or
npm run hub
```

To run on a custom port or prevent auto-opening the browser:
```powershell
# PowerShell (Windows)
$env:PORT='3000'; $env:NO_OPEN='1'; npm run hub
```
```bash
# macOS / Linux
PORT=3000 NO_OPEN=1 npm run hub
```

**Available Web UI Routes:**
- `http://localhost:3000/` — **ZE-Uncage Engine** (Static HTML + SPA/Webflow/Framer)
- `http://localhost:3000/jcodesmore` — **JCodesMore Engine** (Next.js App Router template)
- `http://localhost:3000/ogabriel` — **Ogabriel Engine** (Automated visual & DOM capture)

### Option 2: CLI Mode (Direct Single-Command Clone)
Clone any URL directly from the terminal without opening the Web UI:
```bash
npm run uncage -- https://example.com -o my-cloned-site
```

### Option 3: Serve Any Cloned Output Locally
Preview any exported folder on a local port:
```bash
node scripts/serve-static.mjs ./output/my-cloned-site 4001
```

---

## 📊 Engine Comparison

| Engine | Best For | Output Format | Animations & Fonts | Rebrand Readiness |
|---|---|---|---|---|
| **ZE-Uncage** *(Recommended)* | Webflow, Framer, Marketing & Portfolio Sites | Pure Static HTML/CSS/JS | 100% Native Fidelity (`data-w-id`, GSAP, Webfonts) | Highest — direct in-place text & asset swap |
| **JCodesMore** | React / Next.js App Router Projects | Next.js + Tailwind | High — componentized pages & assets | High — React JSX editing |
| **Ogabriel** | Rapid Multi-Route Prototyping | Vite / Next.js Bundle | Good — captured DOM & media | Medium — build step required |

---

## 🎨 Non-Destructive Rebranding Protocol

When rebranding a cloned site for a client:
1. **Zero Structural Damage:** Never strip or rewrite the cloned layout grid, CSS rules, font definitions, animation classes, interaction IDs (`data-w-id`, Framer motion wrappers), or JS event hooks.
2. **In-Place Text Replacement Only:** Replace copy by editing only the text content inside existing DOM elements while keeping tags, classes, and typography untouched.
3. **In-Place Asset Replacement Only:** Swap image/media sources while preserving container markup, dimensions, aspect ratio, `object-fit` rules, and motion wrappers.

---

## 📁 Project Structure

```text
samxerz-cloner/
├── bin/
│   └── uncage.js                # CLI entry wrapper
├── docs/                        # Architecture notes & plugin guides
├── engines/
│   ├── jcodesmore/              # JCodesMore Next.js cloner template
│   └── ogabriel/                # Ogabriel cloner template
├── scripts/
│   ├── start-hub.ts             # 3-in-1 Hub launcher (default port 3000)
│   ├── run-benchmark.ts         # Multi-engine benchmark runner
│   └── serve-static.mjs         # Lightweight local static preview server
├── src/
│   ├── engines-runner/
│   │   ├── jcodesmore-runner.ts # JCodesMore Playwright + build runner
│   │   └── ogabriel-runner.ts   # Ogabriel Playwright + build runner
│   ├── formats/                 # Export formatters (static HTML, ZIP)
│   ├── ui/                      # 3-in-1 Web Hub frontend (HTML/CSS/JS)
│   ├── assembler.ts             # Offline HTML/CSS/asset path rewriter
│   ├── extractor.ts             # Playwright stealth crawler & SPA hydrator
│   ├── optimizer.ts             # CSS/asset optimization pass
│   ├── pipeline.ts              # End-to-end cloning orchestrator
│   ├── server.ts                # HTTP & SSE API server for all 3 engines
│   ├── watermark-cleaner.ts     # Auto-stripper for Framer/Webflow badges
│   └── index.ts                 # Main CLI & server entry point
├── wiki/                        # CLI reference, FAQ, troubleshooting
├── LICENSE                      # MIT License
├── package.json                 # Scripts & dependencies
└── README.md                    # Documentation & usage guide
```

---

## 🧪 Verification & Tests

```bash
npm run typecheck   # Strict TypeScript check
npm test            # Run Vitest unit test suite
```

---

## 👨‍💻 Developer & Attribution

- **SITE DEVELOPED BY:** Sam Pangilinan · © 2026
- **Portfolio:** [https://www.zeticuz.xyz/](https://www.zeticuz.xyz/)
- **GitHub:** [@ZETIC7Z](https://github.com/ZETIC7Z)

---

## ⭐ Star History

[![Star History Chart](https://api.star-history.com/svg?repos=ZETIC7Z/samxerz-cloner&type=Date)](https://star-history.com/#ZETIC7Z/samxerz-cloner&Date)
