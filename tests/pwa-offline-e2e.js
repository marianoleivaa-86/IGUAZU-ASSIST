const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const puppeteer = require("puppeteer");

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".mp3": "audio/mpeg"
};

async function resolveExecutablePath() {
    if (process.env.CHROME_BIN) {
        return process.env.CHROME_BIN;
    }
    if (typeof puppeteer.executablePath === "function") {
        try {
            const detected = await puppeteer.executablePath();
            if (detected && fs.existsSync(detected)) {
                return detected;
            }
        } catch {
            // fallback a búsqueda automática de Puppeteer
        }
    }
    return undefined;
}

function startStaticServer(projectRoot) {
    const server = http.createServer((req, res) => {
        try {
            const urlPath = (req.url || "/").split("?")[0];
            const safePath = path.normalize(urlPath).replace(/^(\.\.[/\\])+/, "");
            let filePath = path.join(projectRoot, safePath === "/" ? "index.html" : safePath);
            if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
                filePath = path.join(filePath, "index.html");
            }
            if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
                res.writeHead(404, { "Content-Type": "text/plain" });
                res.end("Not Found");
                return;
            }
            const ext = path.extname(filePath).toLowerCase();
            res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
            if (req.method === "HEAD") {
                res.end();
                return;
            }
            fs.createReadStream(filePath).pipe(res);
        } catch (err) {
            res.writeHead(500, { "Content-Type": "text/plain" });
            res.end(err.message);
        }
    });

    return new Promise((resolve, reject) => {
        server.listen(0, "127.0.0.1", () => resolve(server));
        server.on("error", reject);
    });
}

function leerAppShellEsperado(projectRoot) {
    const swSource = fs.readFileSync(path.join(projectRoot, "service-worker.js"), "utf8");
    const cacheMatch = /const\s+CACHE_NAME\s*=\s*"([^"]+)"/.exec(swSource);
    const shellMatch = /const\s+APP_SHELL\s*=\s*\[([\s\S]*?)\];/.exec(swSource);
    const cacheName = cacheMatch ? cacheMatch[1] : null;
    const appShell = shellMatch
        ? Array.from(shellMatch[1].matchAll(/"([^"]+)"/g), m => m[1])
        : [];
    return { cacheName, appShell };
}

async function runPwaOfflineTests(browser, baseUrl, origin, expectedCacheName, expectedAppShell) {
    const results = [];
    const check = (name, ok, details = "") => {
        results.push({ name, ok, details });
        console.log(`${ok ? "PASS" : "FAIL"} [PWA-OFFLINE] ${name}${details ? ` — ${details}` : ""}`);
    };

    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });

    const pageErrors = [];
    const sameOriginOfflineFailures = [];
    const externalFailures = [];
    let offlineActive = false;

    page.on("pageerror", err => pageErrors.push(err.message));
    page.on("requestfailed", req => {
        if (!offlineActive) return;
        const url = req.url();
        const reason = req.failure()?.errorText || "failed";
        if (url.startsWith(origin)) {
            sameOriginOfflineFailures.push(`${url} (${reason})`);
        } else {
            externalFailures.push(`${url} (${reason})`);
        }
    });

    try {
        await page.goto(baseUrl, { waitUntil: "networkidle0" });
        await page.waitForSelector("#nearby-list .place-feed-card", { timeout: 10000 });

        const swInstallState = await page.evaluate(async () => {
            if (!("serviceWorker" in navigator)) return { supported: false };
            const reg = await navigator.serviceWorker.ready;
            return {
                supported: true,
                scope: reg.scope,
                activeScript: reg.active?.scriptURL || null,
                activeState: reg.active?.state || null,
                hasControllerInitial: Boolean(navigator.serviceWorker.controller)
            };
        });
        check(
            "1) Registro e instalación de SW v52",
            swInstallState.supported &&
                swInstallState.activeState === "activated" &&
                Boolean(swInstallState.activeScript?.endsWith("service-worker.js")),
            JSON.stringify(swInstallState)
        );

        await page.reload({ waitUntil: "networkidle0" });
        await page.waitForSelector("#nearby-list .place-feed-card", { timeout: 10000 });

        const controllerAndCache = await page.evaluate(async expectedName => {
            const keys = await caches.keys();
            let cachedUrls = [];
            if (keys.includes(expectedName)) {
                const cache = await caches.open(expectedName);
                const reqs = await cache.keys();
                cachedUrls = reqs.map(r => {
                    const u = new URL(r.url);
                    return u.pathname + u.search;
                });
            }
            return {
                controlled: Boolean(navigator.serviceWorker.controller),
                controllerState: navigator.serviceWorker.controller?.state || null,
                cacheKeys: keys,
                hasExpectedCache: keys.includes(expectedName),
                cachedUrls
            };
        }, expectedCacheName);

        check(
            "2) Service Worker activo y controlando la página",
            controllerAndCache.controlled && controllerAndCache.controllerState === "activated",
            JSON.stringify({
                controlled: controllerAndCache.controlled,
                controllerState: controllerAndCache.controllerState,
                cacheKeys: controllerAndCache.cacheKeys
            })
        );

        const missingFromCache = expectedAppShell.filter(entry => {
            const clean = entry.replace(/^\.\//, "/");
            const target = clean === "/" ? "/index.html" : clean;
            return !controllerAndCache.cachedUrls.some(u => u.endsWith(target) || (clean === "/" && u.endsWith("/")));
        });
        check(
            "3) Precarga completa del App Shell en caché v52",
            controllerAndCache.hasExpectedCache && missingFromCache.length === 0,
            `esperados=${expectedAppShell.length}, cacheados=${controllerAndCache.cachedUrls.length}, faltantes=${missingFromCache.length}${missingFromCache.length ? ` (${missingFromCache.join(", ")})` : ""}`
        );

        // Simular pérdida de conexión
        offlineActive = true;
        await page.setOfflineMode(true);
        await sleep(250);

        const offlineFlagBeforeReload = await page.evaluate(() => ({
            onLine: navigator.onLine,
            toast: document.querySelector("#app-toast")?.textContent || ""
        }));
        check(
            "4) Simulación de pérdida de conexión detectada",
            offlineFlagBeforeReload.onLine === false,
            JSON.stringify(offlineFlagBeforeReload)
        );

        // Recargar completamente sin Internet
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForSelector("#nearby-list .place-feed-card", { timeout: 10000 });
        await sleep(400);

        const offlineUiState = await page.evaluate(() => {
            const cards = document.querySelectorAll("#nearby-list .place-feed-card");
            const hero = document.querySelector("#hero-section");
            const fab = document.querySelector("#tuki-fab");
            return {
                onLine: navigator.onLine,
                controlled: Boolean(navigator.serviceWorker.controller),
                cardCount: cards.length,
                heroVisible: Boolean(hero && getComputedStyle(hero).display !== "none"),
                fabVisible: Boolean(fab && getComputedStyle(fab).display !== "none"),
                lugaresLoaded: typeof lugaresReales !== "undefined" && Array.isArray(lugaresReales) ? lugaresReales.length : 0
            };
        });
        check(
            "5) Recarga offline servida por SW con interfaz principal y lugares disponibles",
            offlineUiState.onLine === false &&
                offlineUiState.controlled &&
                offlineUiState.heroVisible &&
                offlineUiState.fabVisible &&
                offlineUiState.cardCount >= 5 &&
                offlineUiState.lugaresLoaded >= 10,
            JSON.stringify(offlineUiState)
        );

        // Probar buscador local offline
        await page.type("#nearby-search", "Cataratas");
        await sleep(200);
        const searchOfflineCount = await page.$$eval("#nearby-list .place-feed-card", els => els.length);
        await page.click("#nearby-search-clear");
        await sleep(150);
        check(
            "6) Buscador local de lugares funciona offline",
            searchOfflineCount >= 1,
            `resultados="Cataratas": ${searchOfflineCount}`
        );

        // Probar Tuki local offline (incluye carga dinámica de planificador-inteligente.js?v=33 desde SW cache)
        await page.click("#tuki-fab");
        await sleep(200);
        await page.click('button[data-tuki-question="¿Dónde puedo comer?"]');
        await page.waitForSelector("#tuki-conversation .tuki-place-card", { visible: true, timeout: 6000 });
        const tukiOfflineState = await page.evaluate(() => ({
            panelOpen: document.querySelector("#tuki-panel")?.classList.contains("open"),
            placeCards: document.querySelectorAll("#tuki-conversation .tuki-place-card").length,
            followups: document.querySelectorAll("#tuki-conversation .tuki-followup-btn").length,
            firstPlaceName: document.querySelector("#tuki-conversation .tuki-place-card")?.dataset.tukiPlace || null
        }));
        check(
            "7) Tuki local (motor + planificador cacheado + chips + lugares) funciona offline",
            Boolean(tukiOfflineState.panelOpen && tukiOfflineState.placeCards >= 1 && tukiOfflineState.followups >= 1),
            JSON.stringify(tukiOfflineState)
        );

        // Probar navegación a detalle offline desde Tuki (debe minimizar y conservar conversación)
        await page.click("#tuki-conversation .tuki-place-card");
        await sleep(250);
        const detailOfflineState = await page.evaluate(() => ({
            detailVisible: !document.querySelector("#detail")?.classList.contains("hidden"),
            minimized: document.querySelector("#tuki-panel")?.classList.contains("is-minimized"),
            messages: document.querySelectorAll("#tuki-conversation .tuki-message").length
        }));
        check(
            "8) Navegación a detalle offline minimiza Tuki y conserva conversación",
            detailOfflineState.detailVisible && detailOfflineState.minimized && detailOfflineState.messages >= 2,
            JSON.stringify(detailOfflineState)
        );

        check(
            "9) Cero fallos en recursos críticos same-origin durante el modo offline",
            sameOriginOfflineFailures.length === 0 && pageErrors.length === 0,
            `sameOriginFailures=${sameOriginOfflineFailures.length}, pageErrors=${pageErrors.length}, externalExpected=${externalFailures.length}${sameOriginOfflineFailures.length ? ` -> ${sameOriginOfflineFailures.join("; ")}` : ""}`
        );

        // Restablecer conexión y verificar recuperación
        offlineActive = false;
        await page.setOfflineMode(false);
        await sleep(300);
        await page.click("#bnav-home");
        await sleep(250);
        const onlineRecoveryState = await page.evaluate(async () => {
            let fetchManifestOk = false;
            try {
                const res = await fetch("./manifest.json", { cache: "no-store" });
                fetchManifestOk = res.ok;
            } catch {
                fetchManifestOk = false;
            }
            return {
                onLine: navigator.onLine,
                toast: document.querySelector("#app-toast")?.textContent || "",
                fetchManifestOk,
                homeVisible: !document.querySelector("#hero-section")?.classList.contains("hidden")
            };
        });
        check(
            "10) Recuperación al restablecer la conexión online",
            onlineRecoveryState.onLine === true &&
                onlineRecoveryState.fetchManifestOk &&
                onlineRecoveryState.homeVisible,
            JSON.stringify(onlineRecoveryState)
        );
    } finally {
        await context.close();
    }

    return results;
}

async function runResponsiveViewportTest(browser, baseUrl, viewportConfig) {
    const { name, width, height, isMobile } = viewportConfig;
    const results = [];
    const check = (label, ok, details = "") => {
        results.push({ name: `${name} - ${label}`, ok, details });
        console.log(`${ok ? "PASS" : "FAIL"} [RESPONSIVE ${name}] ${label}${details ? ` — ${details}` : ""}`);
    };

    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    await page.setViewport({
        width,
        height,
        deviceScaleFactor: 1,
        isMobile,
        hasTouch: isMobile
    });

    try {
        await page.goto(baseUrl, { waitUntil: "networkidle0" });
        await page.waitForSelector("#tuki-fab", { visible: true, timeout: 8000 });

        const overflowClosed = await page.evaluate(() => ({
            scrollWidth: document.documentElement.scrollWidth,
            innerWidth: window.innerWidth
        }));
        check(
            "Sin scroll horizontal con Tuki cerrado",
            overflowClosed.scrollWidth <= overflowClosed.innerWidth,
            JSON.stringify(overflowClosed)
        );

        // Expandir Tuki
        await page.click("#tuki-fab");
        await sleep(320);

        const expandedCheck = await page.evaluate(mobile => {
            const panel = document.querySelector("#tuki-panel");
            const rect = panel.getBoundingClientRect();
            const conv = document.querySelector("#tuki-conversation");
            const convRect = conv.getBoundingClientRect();
            const formRect = document.querySelector("#tuki-form").getBoundingClientRect();
            const handle = document.querySelector(".tuki-bottomsheet-handle");
            const handleVisible = handle ? getComputedStyle(handle).display !== "none" : false;
            const backdrop = document.querySelector("#tuki-backdrop");
            const backdropHidden = backdrop ? getComputedStyle(backdrop).display === "none" : false;

            const withinViewport =
                rect.left >= -1 &&
                rect.top >= -1 &&
                rect.right <= window.innerWidth + 1 &&
                rect.bottom <= window.innerHeight + 1;

            const geometryOk = mobile
                ? (rect.width >= window.innerWidth - 2 && Math.abs(rect.bottom - window.innerHeight) <= 2 && handleVisible)
                : (Math.abs(rect.width - 380) <= 6 && Math.abs(rect.height - 560) <= 6 && !handleVisible && rect.right >= window.innerWidth - 30);

            return {
                scrollWidth: document.documentElement.scrollWidth,
                innerWidth: window.innerWidth,
                rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height },
                convVisible: convRect.height > 60,
                formInsideViewport: formRect.bottom <= window.innerHeight + 1,
                withinViewport,
                geometryOk,
                backdropHidden
            };
        }, isMobile);

        check(
            "Sin scroll horizontal con Tuki expandido",
            expandedCheck.scrollWidth <= expandedCheck.innerWidth,
            `scrollWidth=${expandedCheck.scrollWidth}, innerWidth=${expandedCheck.innerWidth}`
        );
        check(
            "Ventana expandida correctamente",
            expandedCheck.withinViewport &&
                expandedCheck.geometryOk &&
                expandedCheck.convVisible &&
                expandedCheck.formInsideViewport &&
                expandedCheck.backdropHidden,
            JSON.stringify(expandedCheck)
        );

        // Minimizar Tuki
        await page.click("#tuki-minimize");
        await sleep(320);

        const minimizedCheck = await page.evaluate(mobile => {
            const panel = document.querySelector("#tuki-panel");
            const panelRect = panel.getBoundingClientRect();
            const convStyle = getComputedStyle(document.querySelector("#tuki-conversation"));
            const navRect = document.querySelector(".bottom-nav")?.getBoundingClientRect() || null;
            const fabRect = document.querySelector("#tuki-fab")?.getBoundingClientRect() || null;
            const minBtn = document.querySelector("#tuki-minimize");
            const closeBtn = document.querySelector("#tuki-close");
            const minRect = minBtn.getBoundingClientRect();
            const closeRect = closeBtn.getBoundingClientRect();

            const minPointEl = document.elementFromPoint(minRect.left + minRect.width / 2, minRect.top + minRect.height / 2);
            const closePointEl = document.elementFromPoint(closeRect.left + closeRect.width / 2, closeRect.top + closeRect.height / 2);
            const minClickable = Boolean(minPointEl && (minPointEl === minBtn || minBtn.contains(minPointEl)));
            const closeClickable = Boolean(closePointEl && (closePointEl === closeBtn || closeBtn.contains(closePointEl)));

            const navVisible = Boolean(navRect && navRect.height > 0 && getComputedStyle(document.querySelector(".bottom-nav")).display !== "none");
            const noBottomNavOverlap = (!mobile || !navVisible)
                ? true
                : panelRect.bottom <= navRect.top + 1;

            return {
                scrollWidth: document.documentElement.scrollWidth,
                innerWidth: window.innerWidth,
                isMinimizedClass: panel.classList.contains("is-minimized"),
                panelRect: { left: panelRect.left, top: panelRect.top, right: panelRect.right, bottom: panelRect.bottom, width: panelRect.width, height: panelRect.height },
                convHidden: convStyle.display === "none",
                navTop: navRect?.top ?? null,
                fabLeft: fabRect?.left ?? null,
                noBottomNavOverlap,
                controlsAccessible: minRect.width > 0 && closeRect.width > 0 && minClickable && closeClickable
            };
        }, isMobile);

        check(
            "Barra minimizada visible y sin scroll horizontal",
            minimizedCheck.isMinimizedClass &&
                minimizedCheck.convHidden &&
                minimizedCheck.panelRect.width > 120 &&
                minimizedCheck.panelRect.height >= 50 &&
                minimizedCheck.panelRect.right <= minimizedCheck.innerWidth + 1 &&
                minimizedCheck.scrollWidth <= minimizedCheck.innerWidth,
            JSON.stringify(minimizedCheck)
        );
        check(
            "Ausencia de superposición con bottom-nav y controles accesibles",
            minimizedCheck.noBottomNavOverlap && minimizedCheck.controlsAccessible,
            JSON.stringify({
                noBottomNavOverlap: minimizedCheck.noBottomNavOverlap,
                controlsAccessible: minimizedCheck.controlsAccessible,
                panelBottom: minimizedCheck.panelRect.bottom,
                navTop: minimizedCheck.navTop,
                panelRight: minimizedCheck.panelRect.right,
                fabLeft: minimizedCheck.fabLeft
            })
        );
    } finally {
        await context.close();
    }

    return results;
}

async function main() {
    const projectRoot = path.resolve(__dirname, "..");
    const { cacheName, appShell } = leerAppShellEsperado(projectRoot);
    assert.ok(cacheName, "Debe existir CACHE_NAME en service-worker.js");
    assert.ok(appShell.length > 0, "Debe existir APP_SHELL en service-worker.js");

    let server = null;
    let browser = null;
    let userDataDir = null;
    const allResults = [];

    try {
        server = await startStaticServer(projectRoot);
        const port = server.address().port;
        const origin = `http://127.0.0.1:${port}`;
        const baseUrl = `${origin}/index.html`;

        const runsRoot = path.join(os.tmpdir(), "iguazu-pwa-e2e-runs");
        fs.mkdirSync(runsRoot, { recursive: true });
        userDataDir = fs.mkdtempSync(path.join(runsRoot, "sw-e2e-"));

        const executablePath = await resolveExecutablePath();
        browser = await puppeteer.launch({
            headless: true,
            executablePath,
            args: ["--no-sandbox"],
            userDataDir
        });

        allResults.push(...await runPwaOfflineTests(browser, baseUrl, origin, cacheName, appShell));

        const viewports = [
            { name: "375x812", width: 375, height: 812, isMobile: true },
            { name: "390x844", width: 390, height: 844, isMobile: true },
            { name: "1280x900", width: 1280, height: 900, isMobile: false }
        ];
        for (const vp of viewports) {
            allResults.push(...await runResponsiveViewportTest(browser, baseUrl, vp));
        }

        const passed = allResults.filter(r => r.ok).length;
        const failed = allResults.filter(r => !r.ok);
        console.log(`\nRESUMEN PWA-E2E: ${passed}/${allResults.length} PASS, ${failed.length} FAIL`);
        if (failed.length > 0) {
            for (const f of failed) {
                console.error(`DETALLE FAIL: ${f.name} -> ${f.details}`);
            }
            process.exitCode = 1;
        }
    } finally {
        if (browser) {
            await browser.close().catch(() => {});
        }
        if (userDataDir) {
            fs.rmSync(userDataDir, { recursive: true, force: true });
        }
        if (server) {
            await new Promise(resolve => server.close(() => resolve()));
        }
    }
}

main().catch(err => {
    console.error(`FAIL FATAL: ${err.stack || err.message}`);
    process.exitCode = 1;
});
