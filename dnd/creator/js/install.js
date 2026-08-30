/**
 * install.js - the bits that make this behave like an app rather than a page.
 *
 * Registers the service worker, and offers two things on the roster screen:
 * an install button where the browser supports one, and a "make available
 * offline" button that pulls the whole rules database into the cache so the
 * app works with no network at all.
 *
 * One constraint worth knowing, because it is the thing most likely to bite:
 * service workers only run on a SECURE origin. That means https:// or
 * localhost. A phone opening http://192.168.1.x:8123 over the LAN gets no
 * worker at all, so nothing here registers and the app simply behaves as an
 * ordinary web page. Everything degrades quietly; see isSupported below.
 */

import { el, notice, toast } from "./ui.js";

/** The datasets that are fetched lazily, and so are not in the install shell. */
const LAZY_DATA = [
	"spells.json",
	"magic-items.json",
	"magic-variants.json",
	"optional-features.json",
	"reference.json",
	"creatures.json",
];

/** Set by the browser when the app is installable; consumed by the button. */
let installPrompt = null;

/**
 * True when a service worker could actually run here.
 *
 * `navigator.serviceWorker` is simply absent on an insecure origin, so this
 * doubles as the secure-context test.
 */
export const isSupported = () => "serviceWorker" in navigator;

/** True when the app is already running from the home screen. */
export const isInstalled = () =>
	window.matchMedia("(display-mode: standalone)").matches
	|| window.navigator.standalone === true;

export function registerServiceWorker() {
	if (!isSupported()) return;

	window.addEventListener("beforeinstallprompt", (e) => {
		// Suppress the browser's own banner; the roster offers a button instead.
		e.preventDefault();
		installPrompt = e;
		window.dispatchEvent(new CustomEvent("ll-installable"));
	});

	// Both paths resolve against the PAGE, not this module -- the page being
	// /dnd/character-creator.html, so "sw.js" is /dnd/sw.js. Writing "../sw.js"
	// here (module-relative, as it looks) asks for /sw.js and 404s.
	//
	// /dnd/ is also the shallowest scope that covers the page and everything it
	// loads, which is why the worker lives a directory above the app's code.
	//
	// Modules are deferred, so `load` may already have fired by the time this
	// runs; waiting for it unconditionally meant never registering at all.
	const register = () => {
		navigator.serviceWorker.register("sw.js", { scope: "./" })
			.catch((err) => console.warn("[install] service worker did not register:", err));
	};

	if (document.readyState === "complete") register();
	else window.addEventListener("load", register, { once: true });
}

/**
 * The roster's install / offline controls.
 *
 * Returns null when there is nothing useful to offer, so the roster does not
 * grow a dead button on a desktop that already has the app open.
 */
export function installControls() {
	if (!isSupported()) {
		// Worth saying out loud rather than silently missing: over plain http on
		// a LAN address this is the expected state, and the fix is not obvious.
		if (window.location.protocol === "http:" && window.location.hostname !== "localhost") {
			return el("p.install-note.muted", {
				text: "Offline install needs https:// or localhost. Over a plain LAN address the app still works, but cannot be installed to a home screen.",
			});
		}
		return null;
	}

	const row = el("div.install-row");

	const render = () => {
		const buttons = [];

		if (installPrompt && !isInstalled()) {
			buttons.push(el("button.btn.btn--primary", {
				type: "button",
				text: "Install app",
				title: "Add to your home screen and run without browser chrome",
				onclick: async () => {
					installPrompt.prompt();
					const { outcome } = await installPrompt.userChoice;
					installPrompt = null;
					toast(outcome === "accepted" ? "Installed." : "Install dismissed.");
					render();
				},
			}));
		}

		buttons.push(el("button.btn", {
			type: "button",
			text: "Make available offline",
			title: "Download the whole rules database into this device's cache",
			onclick: () => cacheEverything(),
		}));

		row.replaceChildren(...buttons);
	};

	window.addEventListener("ll-installable", render);
	render();
	return row;
}

/**
 * Pulls the lazily-loaded datasets into the cache.
 *
 * About seven megabytes, so it reports progress rather than appearing to hang,
 * and it is a deliberate button press rather than something that happens on
 * first load over someone's phone data.
 */
function cacheEverything() {
	if (!navigator.serviceWorker.controller) {
		toast("Reload once first, then try again.");
		return;
	}

	toast("Downloading the rules database…");
	const files = LAZY_DATA.map((f) => `./creator/data/${f}`);

	const onMessage = (event) => {
		if (event.data?.type !== "cached-everything") return;
		navigator.serviceWorker.removeEventListener("message", onMessage);
		const { done, total } = event.data;
		toast(done === total
			? "Everything is available offline."
			: `Cached ${done} of ${total} files; the rest will load when you next have a connection.`);
	};

	navigator.serviceWorker.addEventListener("message", onMessage);
	navigator.serviceWorker.controller.postMessage({ type: "cache-everything", files });
}
