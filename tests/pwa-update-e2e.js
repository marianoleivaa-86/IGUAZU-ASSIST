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

function crearServiceWorkerV51DesdeV52(swV52Source) {
    return swV52Source
        .replace('const CACHE_NAME = "iguazu-assist-v52";', 'const CACHE_NAME = "iguazu-assist-v51";')
        .replace(
            'const HISTORICAL_CACHES = ["iguazu-assist-v51", "iguazu-assist-v50", "iguazu-assist-v48", "iguazu-assist-v47"];',
            'const HISTORICAL_CACHES = ["iguazu-assist-v50", "iguazu-assist-v48", "iguazu-assist-v47"];'
        );
}

function startVersionedStaticServer(projectRoot) {
    const swV52Source = fs.readFileSync(path.join(projectRoot, "service-worker.js"), "utf8");
    const swV51Source = crearServiceWorkerV51DesdeV52(swV52Source);
    let swVersion = "v51";

    const server = http.createServer((req, res) => {
        try {
            const urlPath = (req.url || "/").split("?")[0];
            if (urlPath === "/service-worker.js") {
                const body = swVersion === "v51" ? swV51Source : swV52Source;
                res.writeHead(200, {
                    "Content-Type": MIME_TYPES[".js"],
                    "Cache-Control": "no-cache, no-store, must-revalidate"
                });
                if (req.method === "HEAD") {
                    res.end();
                    return;
                }
                res.end(body);
                return;
            }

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

    return {
        setSwVersion: v => { swVersion = v; },
        listen: () => new Promise((resolve, reject) => {
            server.listen(0, "127.0.0.1", () => resolve(server));
            server.on("error", reject);
        }),
        close: () => new Promise(resolve => {
            server.closeAllConnections?.();
            server.close(() => resolve());
        })
    };
}

async function main() {
    const projectRoot = path.resolve(__dirname, "..");
    const serverCtl = startVersionedStaticServer(projectRoot);
    let browser = null;
    let userDataDir = null;
    const results = [];

    const check = (name, ok, details = "") => {
        results.push({ name, ok, details });
        console.log(`${ok ? "PASS" : "FAIL"} [PWA-UPDATE] ${name}${details ? ` — ${details}` : ""}`);
    };

    try {
        const server = await serverCtl.listen();
        const origin = `http://127.0.0.1:${server.address().port}`;
        const baseUrl = `${origin}/index.html`;

        const runsRoot = path.join(os.tmpdir(), "iguazu-pwa-update-runs");
        fs.mkdirSync(runsRoot, { recursive: true });
        userDataDir = fs.mkdtempSync(path.join(runsRoot, "sw-update-"));

        const executablePath = await resolveExecutablePath();
        browser = await puppeteer.launch({
            headless: true,
            executablePath,
            args: ["--no-sandbox"],
            userDataDir
        });

        const context = await browser.createBrowserContext();
        const tab1 = await context.newPage();
        await tab1.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });

        const tab1Errors = [];
        tab1.on("pageerror", err => tab1Errors.push(err.message));

        // Instrumentar controllerchange antes de recargar con v51
        await tab1.evaluateOnNewDocument(() => {
            window.__swControllerChanges = 0;
            if ("serviceWorker" in navigator) {
                navigator.serviceWorker.addEventListener("controllerchange", () => {
                    window.__swControllerChanges += 1;
                });
            }
        });

        // 1. Instalación inicial con SW v51 + caché obsoleta v46 de prueba
        await tab1.goto(baseUrl, { waitUntil: "networkidle0" });
        await tab1.waitForSelector("#nearby-list .place-feed-card", { timeout: 10000 });

        const estadoInicialV51 = await tab1.evaluate(async () => {
            const reg = await navigator.serviceWorker.ready;
            await caches.open("iguazu-assist-v46").then(c => c.put("./obsoleto.txt", new Response("old")));
            const keys = await caches.keys();
            return {
                activeState: reg.active?.state || null,
                hasV51: keys.includes("iguazu-assist-v51"),
                hasObsoleteV46: keys.includes("iguazu-assist-v46")
            };
        });
        check(
            "1) Instalación inicial con Service Worker v51",
            estadoInicialV51.activeState === "activated" && estadoInicialV51.hasV51 && estadoInicialV51.hasObsoleteV46,
            JSON.stringify(estadoInicialV51)
        );

        // Recargar tab1 para asegurar que inicia ya controlada por v51 (yaTeniaControladorAlIniciar = true)
        await tab1.reload({ waitUntil: "networkidle0" });
        await tab1.waitForSelector("#nearby-list .place-feed-card", { timeout: 10000 });

        // Abrir tab2 controlada también por v51
        const tab2 = await context.newPage();
        await tab2.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 });
        const tab2Errors = [];
        tab2.on("pageerror", err => tab2Errors.push(err.message));
        await tab2.evaluateOnNewDocument(() => {
            window.__swControllerChanges = 0;
            if ("serviceWorker" in navigator) {
                navigator.serviceWorker.addEventListener("controllerchange", () => {
                    window.__swControllerChanges += 1;
                });
            }
        });
        await tab2.goto(baseUrl, { waitUntil: "networkidle0" });
        await tab2.waitForSelector("#nearby-list .place-feed-card", { timeout: 10000 });

        const tab2Inicial = await tab2.evaluate(() => ({
            controlled: Boolean(navigator.serviceWorker.controller),
            bannerHidden: document.querySelector("#pwa-update-banner")?.classList.contains("hidden")
        }));
        check(
            "2) Pestaña secundaria iniciada y controlada por v51 sin banner prematuro",
            tab2Inicial.controlled && tab2Inicial.bannerHidden,
            JSON.stringify(tab2Inicial)
        );

        // 2-3. Publicar v52 en el servidor y detectar nueva versión
        serverCtl.setSwVersion("v52");
        await tab1.evaluate(async () => {
            const reg = await navigator.serviceWorker.getRegistration();
            if (reg) await reg.update();
        });

        await tab1.waitForFunction(() => {
            const banner = document.querySelector("#pwa-update-banner");
            const btn = document.querySelector("#pwa-update-btn");
            return banner && !banner.classList.contains("hidden") && btn && btn.textContent.trim() === "Actualizar";
        }, { timeout: 10000 });

        const bannerTab1 = await tab1.evaluate(async () => {
            const reg = await navigator.serviceWorker.getRegistration();
            return {
                hasWaiting: Boolean(reg?.waiting),
                waitingState: reg?.waiting?.state || null,
                bannerVisible: !document.querySelector("#pwa-update-banner")?.classList.contains("hidden"),
                text: document.querySelector("#pwa-update-text")?.textContent?.trim(),
                btnText: document.querySelector("#pwa-update-btn")?.textContent?.trim(),
                btnDisabled: document.querySelector("#pwa-update-btn")?.disabled
            };
        });
        check(
            "3-4) Detección de v52 en waiting y aparición del banner de actualización",
            bannerTab1.hasWaiting &&
                bannerTab1.waitingState === "installed" &&
                bannerTab1.bannerVisible &&
                bannerTab1.text === "Hay una nueva versión disponible" &&
                bannerTab1.btnText === "Actualizar" &&
                !bannerTab1.btnDisabled,
            JSON.stringify(bannerTab1)
        );

        // 5-8. Aceptar actualización en tab1 -> envía skipWaiting -> activa v52 -> controllerchange -> recarga tab1
        await tab1.bringToFront();
        let reloaded = false;
        const navPromise = tab1.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 8000 })
            .then(() => { reloaded = true; })
            .catch(() => {});
        await tab1.click("#pwa-update-btn");
        await navPromise;

        if (!reloaded) {
            const diag = await tab1.evaluate(async () => {
                const reg = await navigator.serviceWorker.getRegistration();
                const keys = await caches.keys();
                return {
                    controllerChanges: window.__swControllerChanges,
                    btnText: document.querySelector("#pwa-update-btn")?.textContent,
                    bannerText: document.querySelector("#pwa-update-text")?.textContent,
                    waitingState: reg?.waiting?.state || null,
                    activeState: reg?.active?.state || null,
                    cacheKeys: keys
                };
            });
            console.error("DIAGNÓSTICO NO RELOAD:", JSON.stringify(diag));
            throw new Error(`No ocurrió recarga tras click en Actualizar: ${JSON.stringify(diag)}`);
        }
        await tab1.waitForSelector("#nearby-list .place-feed-card", { timeout: 10000 });

        const postUpdateTab1 = await tab1.evaluate(async () => {
            const reg = await navigator.serviceWorker.getRegistration();
            const keys = await caches.keys();
            const hasV52 = keys.includes("iguazu-assist-v52");
            let v52Count = 0;
            if (hasV52) {
                const c = await caches.open("iguazu-assist-v52");
                v52Count = (await c.keys()).length;
            }
            return {
                controlled: Boolean(navigator.serviceWorker.controller),
                controllerState: navigator.serviceWorker.controller?.state || null,
                activeState: reg?.active?.state || null,
                waitingNull: !reg?.waiting,
                cacheKeys: keys,
                hasV52,
                v52Count,
                preservesHistoricalV51: keys.includes("iguazu-assist-v51"),
                deletedObsoleteV46: !keys.includes("iguazu-assist-v46"),
                bannerHiddenAfterReload: document.querySelector("#pwa-update-banner")?.classList.contains("hidden"),
                cards: document.querySelectorAll("#nearby-list .place-feed-card").length
            };
        });

        check(
            "5-8) Botón Actualizar dispara skipWaiting, activa v52, ejecuta controllerchange y recarga Tab 1",
            postUpdateTab1.controlled &&
                postUpdateTab1.controllerState === "activated" &&
                postUpdateTab1.activeState === "activated" &&
                postUpdateTab1.waitingNull &&
                postUpdateTab1.bannerHiddenAfterReload,
            JSON.stringify({
                controlled: postUpdateTab1.controlled,
                controllerState: postUpdateTab1.controllerState,
                waitingNull: postUpdateTab1.waitingNull,
                bannerHiddenAfterReload: postUpdateTab1.bannerHiddenAfterReload
            })
        );

        check(
            "9-10) v52 controla la app y limpia cachés obsoletas respetando HISTORICAL_CACHES",
            postUpdateTab1.hasV52 &&
                postUpdateTab1.v52Count >= 48 &&
                postUpdateTab1.preservesHistoricalV51 &&
                postUpdateTab1.deletedObsoleteV46,
            JSON.stringify({
                cacheKeys: postUpdateTab1.cacheKeys,
                v52Count: postUpdateTab1.v52Count,
                preservesHistoricalV51: postUpdateTab1.preservesHistoricalV51,
                deletedObsoleteV46: postUpdateTab1.deletedObsoleteV46
            })
        );

        // 11. Verificar que la app continúa funcionando en Tab 1 tras actualizar a v52
        await tab1.click("#tuki-fab");
        await sleep(200);
        await tab1.click('button[data-tuki-question="¿Qué puedo hacer ahora?"]');
        await tab1.waitForSelector("#tuki-conversation .tuki-place-card", { visible: true, timeout: 6000 });
        const tukiPostUpdate = await tab1.evaluate(() => ({
            cardsHome: document.querySelectorAll("#nearby-list .place-feed-card").length,
            tukiCards: document.querySelectorAll("#tuki-conversation .tuki-place-card").length,
            tukiFollowups: document.querySelectorAll("#tuki-conversation .tuki-followup-btn").length
        }));
        check(
            "11) Aplicación y Tuki continúan operativos tras actualizar a v52",
            tukiPostUpdate.cardsHome >= 5 && tukiPostUpdate.tukiCards >= 1 && tukiPostUpdate.tukiFollowups >= 1,
            JSON.stringify(tukiPostUpdate)
        );

        // 12. Verificar comportamiento de controllerchange y banner de recarga en Tab 2
        await tab2.bringToFront();
        await tab2.waitForFunction(() => {
            const banner = document.querySelector("#pwa-update-banner");
            const btn = document.querySelector("#pwa-update-btn");
            return banner && !banner.classList.contains("hidden") && btn && btn.textContent.trim() === "Recargar";
        }, { timeout: 8000 });

        const bannerTab2 = await tab2.evaluate(() => ({
            controllerChanges: window.__swControllerChanges,
            bannerVisible: !document.querySelector("#pwa-update-banner")?.classList.contains("hidden"),
            text: document.querySelector("#pwa-update-text")?.textContent?.trim(),
            btnText: document.querySelector("#pwa-update-btn")?.textContent?.trim(),
            btnDisabled: document.querySelector("#pwa-update-btn")?.disabled
        }));
        check(
            "12a) Tab 2 recibe controllerchange y muestra aviso no destructivo con botón Recargar",
            bannerTab2.controllerChanges >= 1 &&
                bannerTab2.bannerVisible &&
                bannerTab2.text === "Hay una nueva versión activa. Podés recargar cuando quieras." &&
                bannerTab2.btnText === "Recargar" &&
                !bannerTab2.btnDisabled,
            JSON.stringify(bannerTab2)
        );

        const navPromiseTab2 = tab2.waitForNavigation({ waitUntil: "networkidle0", timeout: 10000 });
        await tab2.click("#pwa-update-btn");
        await navPromiseTab2;
        await tab2.waitForSelector("#nearby-list .place-feed-card", { timeout: 10000 });

        const tab2Reloaded = await tab2.evaluate(() => ({
            controlled: Boolean(navigator.serviceWorker.controller),
            bannerHidden: document.querySelector("#pwa-update-banner")?.classList.contains("hidden"),
            cards: document.querySelectorAll("#nearby-list .place-feed-card").length
        }));
        check(
            "12b) Botón Recargar en Tab 2 recarga limpiamente bajo v52",
            tab2Reloaded.controlled && tab2Reloaded.bannerHidden && tab2Reloaded.cards >= 5,
            JSON.stringify(tab2Reloaded)
        );

        check(
            "13) Sin errores JavaScript no capturados en ambas pestañas",
            tab1Errors.length === 0 && tab2Errors.length === 0,
            `tab1Errors=${tab1Errors.length}, tab2Errors=${tab2Errors.length}`
        );

        await context.close();

        const passed = results.filter(r => r.ok).length;
        const failed = results.filter(r => !r.ok);
        console.log(`\nRESUMEN PWA-UPDATE: ${passed}/${results.length} PASS, ${failed.length} FAIL`);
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
        await serverCtl.close().catch(() => {});
    }
}

main().catch(err => {
    console.error(`FAIL FATAL: ${err.stack || err.message}`);
    process.exitCode = 1;
});
