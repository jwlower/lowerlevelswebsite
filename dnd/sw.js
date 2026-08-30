/**
 * The character creator's service worker.
 *
 * It lives in /dnd/ rather than /dnd/creator/ because a worker can only control
 * pages at or below its own path, and the page itself is /dnd/character-creator.html.
 *
 * Two caching strategies, chosen per kind of file:
 *
 *   code    network first, cache as a fallback. The app is edited constantly and
 *           a cache-first worker would serve yesterday's modules -- exactly the
 *           stale-JavaScript problem that wasted hours before the dev server
 *           started sending no-store. Offline still works, from the fallback.
 *
 *   data    cache first. The rules database is ten megabytes of generated JSON
 *           that only changes when the extractor is re-run, so re-fetching it
 *           over the LAN on every load is pure waste.
 *
 * Bump VERSION to retire every old cache at once.
 */

const VERSION = "v1";
const SHELL_CACHE = `ll-shell-${VERSION}`;
const DATA_CACHE = `ll-data-${VERSION}`;

/**
 * Enough to open the app cold with no network.
 *
 * The lazily-loaded datasets (spells, magic items, creatures, the glossary) are
 * deliberately absent: together they are most of the ten megabytes, and they
 * are cached the first time they are actually used instead.
 */
const SHELL = [
	"./character-creator.html",
	"../styles.css",
	"./creator/creator.css",
	"./creator/manifest.webmanifest",
	"./creator/icons/icon-192.png",
	"./creator/icons/icon-512.png",
	"./creator/js/app.js",
	"./creator/data/meta.json",
	"./creator/data/rules.json",
	"./creator/data/species.json",
	"./creator/data/classes.json",
	"./creator/data/backgrounds.json",
	"./creator/data/feats.json",
	"./creator/data/equipment.json",
];

const isData = (url) => url.pathname.includes("/creator/data/");
const isIcon = (url) => url.pathname.includes("/creator/icons/");

self.addEventListener("install", (event) => {
	event.waitUntil((async () => {
		const cache = await caches.open(SHELL_CACHE);
		// One bad URL must not fail the whole install, so they are added singly.
		await Promise.all(SHELL.map(async (path) => {
			try { await cache.add(new Request(path, { cache: "reload" })); }
			catch (err) { console.warn("[sw] could not precache", path, err); }
		}));
		// The JS modules are discovered through app.js at runtime; they land in
		// the cache on first visit rather than being listed by hand here, which
		// would rot every time a module is added.
		await self.skipWaiting();
	})());
});

self.addEventListener("activate", (event) => {
	event.waitUntil((async () => {
		const keep = new Set([SHELL_CACHE, DATA_CACHE]);
		for (const name of await caches.keys()) {
			if (name.startsWith("ll-") && !keep.has(name)) await caches.delete(name);
		}
		await self.clients.claim();
	})());
});

self.addEventListener("fetch", (event) => {
	const { request } = event;
	if (request.method !== "GET") return;

	const url = new URL(request.url);
	// Never touch another origin, and never touch the rest of the site.
	if (url.origin !== self.location.origin) return;
	if (!url.pathname.includes("/dnd/")) return;

	// The database and the icons: serve from cache, fetch only when missing.
	if (isData(url) || isIcon(url)) {
		event.respondWith((async () => {
			const cache = await caches.open(DATA_CACHE);
			const hit = await cache.match(request);
			if (hit) return hit;
			const res = await fetch(request);
			if (res.ok) cache.put(request, res.clone());
			return res;
		})());
		return;
	}

	// Everything else -- the page, the CSS, the modules: newest wins, with the
	// cache standing in only when the network is unreachable.
	event.respondWith((async () => {
		const cache = await caches.open(SHELL_CACHE);
		try {
			const res = await fetch(request);
			if (res.ok) cache.put(request, res.clone());
			return res;
		} catch (err) {
			const hit = await cache.match(request);
			if (hit) return hit;
			// A navigation with nothing cached still has to render something.
			if (request.mode === "navigate") {
				const page = await cache.match("./character-creator.html");
				if (page) return page;
			}
			throw err;
		}
	})());
});

/** Lets the page ask for the whole database to be cached for offline play. */
self.addEventListener("message", (event) => {
	if (event.data?.type !== "cache-everything") return;
	event.waitUntil((async () => {
		const cache = await caches.open(DATA_CACHE);
		const files = event.data.files ?? [];
		let done = 0;
		for (const path of files) {
			try { await cache.add(new Request(path, { cache: "reload" })); done++; }
			catch (err) { console.warn("[sw] could not cache", path, err); }
		}
		for (const client of await self.clients.matchAll()) {
			client.postMessage({ type: "cached-everything", done, total: files.length });
		}
	})());
});
