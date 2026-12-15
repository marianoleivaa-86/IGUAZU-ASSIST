const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const TUKI_SOURCE = fs.readFileSync(path.join(__dirname, "..", "tuki-asistente.js"), "utf8");

function crearNodoMock(id = "", { focusable = true, inHeader = false, parentPanel = null } = {}) {
    const clases = new Set();
    const attrs = {};
    const listeners = new Map();
    const children = [];

    const nodo = {
        id,
        value: "",
        style: {},
        scrollTop: 0,
        textContent: "",
        disabled: false,
        isConnected: true,
        offsetParent: focusable ? {} : null,
        get className() {
            return Array.from(clases).join(" ");
        },
        classList: {
            add: (...cls) => cls.forEach(c => clases.add(c)),
            remove: (...cls) => cls.forEach(c => clases.delete(c)),
            contains: c => clases.has(c),
            toggle: (c, force) => {
                if (force === undefined) {
                    if (clases.has(c)) clases.delete(c);
                    else clases.add(c);
                } else if (force) {
                    clases.add(c);
                } else {
                    clases.delete(c);
                }
            }
        },
        setAttribute: (k, v) => { attrs[k] = String(v); },
        getAttribute: k => attrs[k] ?? null,
        addEventListener: (tipo, fn) => {
            if (!listeners.has(tipo)) listeners.set(tipo, []);
            listeners.get(tipo).push(fn);
        },
        dispatchEvent: evento => {
            for (const fn of listeners.get(evento.type) || []) {
                fn(evento);
            }
        },
        click: () => {
            nodo.dispatchEvent({ type: "click", preventDefault() {}, stopImmediatePropagation() {} });
        },
        focus: () => {
            if (nodo._onFocus) nodo._onFocus(nodo);
        },
        querySelector: sel => children.find(c => c._selector === sel) || null,
        querySelectorAll: () => [],
        closest: sel => {
            if (sel === ".tuki-panel-header" && inHeader) return {};
            return null;
        },
        contains: target => target === nodo || children.includes(target),
        getClientRects: () => (focusable ? [{}] : []),
        getBoundingClientRect: () => ({ left: 20, top: 20, width: 64, height: 64 }),
        _children: children,
        _parentPanel: parentPanel
    };
    return nodo;
}

function crearHarnessChatFlotante() {
    let activeElement = null;
    const setActive = el => { activeElement = el; };

    const bodyListeners = new Map();
    const triggerInicial = crearNodoMock("btn-trigger");
    triggerInicial._onFocus = setActive;
    activeElement = triggerInicial;

    const panel = crearNodoMock("tuki-panel");
    const backdrop = crearNodoMock("tuki-backdrop");
    backdrop.classList.add("hidden");
    const fab = crearNodoMock("tuki-fab");
    fab._onFocus = setActive;

    const minIcon = { _selector: ".tuki-icon-minimize", textContent: "−" };
    const minimizeBtn = crearNodoMock("tuki-minimize", { inHeader: true, parentPanel: panel });
    minimizeBtn._children.push(minIcon);
    minimizeBtn._onFocus = setActive;

    const closeBtn = crearNodoMock("tuki-close", { inHeader: true, parentPanel: panel });
    closeBtn._onFocus = setActive;

    const input = crearNodoMock("tuki-input", { inHeader: false, parentPanel: panel });
    input._onFocus = setActive;

    const form = crearNodoMock("tuki-form", { inHeader: false, parentPanel: panel });
    form.requestSubmit = () => {};

    const conversacion = crearNodoMock("tuki-conversation", { inHeader: false, parentPanel: panel });
    const mainMenuPanel = crearNodoMock("main-menu-panel");
    mainMenuPanel.classList.add("hidden");
    const mainMenuClose = crearNodoMock("main-menu-close");
    mainMenuClose.addEventListener("click", () => mainMenuPanel.classList.add("hidden"));

    panel._children.push(minimizeBtn, closeBtn, input, conversacion);
    panel.contains = target => target === panel || panel._children.includes(target);
    panel.querySelectorAll = () => [minimizeBtn, closeBtn, input];

    const elementos = {
        "#tuki-panel": panel,
        "#tuki-backdrop": backdrop,
        "#tuki-fab": fab,
        "#tuki-minimize": minimizeBtn,
        "#tuki-close": closeBtn,
        "#tuki-form": form,
        "#tuki-input": input,
        "#tuki-conversation": conversacion,
        "#main-menu-panel": mainMenuPanel,
        "#main-menu-close": mainMenuClose
    };

    const documentMock = {
        readyState: "complete",
        body: { classList: crearNodoMock("body").classList },
        get activeElement() {
            return activeElement;
        },
        set activeElement(v) {
            activeElement = v;
        },
        querySelector: sel => elementos[sel] || null,
        querySelectorAll: () => [],
        addEventListener: (tipo, fn) => {
            if (!bodyListeners.has(tipo)) bodyListeners.set(tipo, []);
            bodyListeners.get(tipo).push(fn);
        }
    };

    const ventana = {
        I18n: { t: (_k, fb) => fb, placeText: (l, c) => l?.[c] || "" },
        addEventListener() {},
        setTimeout: fn => { fn(); return 1; },
        clearTimeout() {},
        innerWidth: 1280,
        innerHeight: 800,
        PlanificadorAPI: {}
    };

    const contexto = {
        window: ventana,
        document: documentMock,
        navigator: { onLine: true },
        AppState: { audioActivo: false, volumenAmbiente: 58, userCoords: null },
        SoundFX: { setAmbientVolume() {} },
        lugaresReales: [],
        CONFIG_APP: { coordenadasCentro: { lat: -25.6, lng: -54.57 } },
        AgendaEventos: {},
        escapar: v => String(v ?? ""),
        escaparAttr: v => String(v ?? ""),
        console,
        setTimeout: ventana.setTimeout,
        clearTimeout: () => {},
        Intl, Date, Number, String, Boolean, Object, Array, Set, Promise, Math
    };
    ventana.window = ventana;
    vm.createContext(contexto);
    vm.runInContext(TUKI_SOURCE, contexto);

    const enviarKeydown = (key, { shiftKey = false } = {}) => {
        let prevented = false;
        const evento = {
            type: "keydown",
            key,
            shiftKey,
            preventDefault() { prevented = true; }
        };
        for (const fn of bodyListeners.get("keydown") || []) {
            fn(evento);
        }
        return prevented;
    };

    return {
        api: contexto.window.TukiAsistente,
        panel,
        backdrop,
        fab,
        minimizeBtn,
        minIcon,
        closeBtn,
        input,
        conversacion,
        mainMenuPanel,
        triggerInicial,
        getActiveElement: () => activeElement,
        setActiveElement: setActive,
        enviarKeydown
    };
}

test("Fase 1: #tuki-minimize alterna minimizado y restauración preservando historial, scroll y foco", () => {
    const h = crearHarnessChatFlotante();

    assert.equal(h.api.estaAbierto(), false);
    assert.equal(h.api.estaMinimizado(), false);

    h.api.abrir();
    assert.equal(h.api.estaAbierto(), true);
    assert.equal(h.api.estaMinimizado(), false);
    assert.equal(h.panel.classList.contains("open"), true);
    assert.equal(h.backdrop.classList.contains("hidden"), true);
    assert.equal(h.getActiveElement(), h.input);

    h.conversacion.scrollTop = 240;
    h.minimizeBtn.click();

    assert.equal(h.api.estaAbierto(), true);
    assert.equal(h.api.estaMinimizado(), true);
    assert.equal(h.panel.classList.contains("is-minimized"), true);
    assert.equal(h.panel.getAttribute("aria-hidden"), "false");
    assert.equal(h.minimizeBtn.getAttribute("aria-expanded"), "false");
    assert.equal(h.minIcon.textContent, "+");
    assert.equal(h.fab.classList.contains("has-active-chat"), true);
    assert.equal(h.getActiveElement(), h.minimizeBtn);

    h.conversacion.scrollTop = 0;
    h.minimizeBtn.click();

    assert.equal(h.api.estaAbierto(), true);
    assert.equal(h.api.estaMinimizado(), false);
    assert.equal(h.panel.classList.contains("is-minimized"), false);
    assert.equal(h.minimizeBtn.getAttribute("aria-expanded"), "true");
    assert.equal(h.minIcon.textContent, "−");
    assert.equal(h.conversacion.scrollTop, 240);
    assert.equal(h.getActiveElement(), h.input);
});

test("Fase 1: abrir desde FAB cuando está minimizado restaura sin perder ultimoFoco original", () => {
    const h = crearHarnessChatFlotante();
    h.setActiveElement(h.triggerInicial);

    h.api.abrir();
    h.api.minimizar();
    h.fab.click();

    assert.equal(h.api.estaMinimizado(), false);
    assert.equal(h.getActiveElement(), h.input);

    h.api.cerrar();
    assert.equal(h.api.estaAbierto(), false);
    assert.equal(h.getActiveElement(), h.triggerInicial);
});

test("Fase 1: Tab, Shift+Tab y Escape distinguen estados cerrado, expandido y minimizado", () => {
    const h = crearHarnessChatFlotante();

    // Cerrado: no intercepta Tab ni Escape
    assert.equal(h.enviarKeydown("Tab"), false);
    assert.equal(h.enviarKeydown("Escape"), false);

    // Abierto (expandido): cicla Tab / Shift+Tab dentro del panel
    h.api.abrir();
    h.setActiveElement(h.input);
    assert.equal(h.enviarKeydown("Tab"), true);
    assert.equal(h.getActiveElement(), h.minimizeBtn);

    assert.equal(h.enviarKeydown("Tab", { shiftKey: true }), true);
    assert.equal(h.getActiveElement(), h.input);

    // Minimizado: NO atrapa Tab ni Shift+Tab fuera del panel
    h.api.minimizar();
    h.setActiveElement(h.triggerInicial);
    assert.equal(h.enviarKeydown("Tab"), false);
    assert.equal(h.enviarKeydown("Tab", { shiftKey: true }), false);
    assert.equal(h.getActiveElement(), h.triggerInicial);

    // Escape con foco fuera del panel minimizado no cierra Tuki
    assert.equal(h.enviarKeydown("Escape"), false);
    assert.equal(h.api.estaAbierto(), true);

    // Escape con foco dentro del header minimizado cierra Tuki limpiamente
    h.setActiveElement(h.minimizeBtn);
    assert.equal(h.enviarKeydown("Escape"), true);
    assert.equal(h.api.estaAbierto(), false);
    assert.equal(h.api.estaMinimizado(), false);
});

test("Fase 1: abrir o restaurar Tuki cierra #main-menu-panel si estaba abierto", () => {
    const h = crearHarnessChatFlotante();
    h.mainMenuPanel.classList.remove("hidden");

    h.api.abrir();
    assert.equal(h.mainMenuPanel.classList.contains("hidden"), true);
});
