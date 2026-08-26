/**
 * compendium.js - the reference library.
 *
 * Three catalogues (items, spells, feats) that exist to be browsed rather than
 * chosen from. This is deliberately outside the character wizard: a player
 * reading up on what a Ring of Spell Storing does, or what every 3rd-level
 * Wizard spell is, should not have to open a character first.
 *
 * How filtering works
 * -------------------
 * Everything funnels through one query string, and the tag chips are just a
 * discoverable way to edit it. Typing `level:3 school:evocation` and clicking
 * the "3" and "Evocation" chips produce exactly the same state, so a player who
 * learns the chips has already learned the syntax.
 *
 *   bare words     match the name, and the description text
 *   key:value      a facet filter; repeat a key to mean "or"
 *   -key:value     excludes
 *
 * Facets are declared per catalogue below. Each declares how to pull its values
 * off an entry, which is the only catalogue-specific part -- the parser, the
 * chip rendering, the counting and the results list are shared.
 */

import { db, ensure } from "./data.js";
import { el, notice, debounce, modal, rulesHtml } from "./ui.js";
import { showReference, showSpell } from "./glossary.js";

/* ------------------------------------------------------------------ *
 * The query
 * ------------------------------------------------------------------ */

/**
 * Splits a query into free text and facet filters.
 *
 * Quoted values keep their spaces (`rarity:"very rare"`), which matters because
 * half the interesting rarities have one.
 */
export function parseQuery(input) {
	const text = [];
	const include = new Map(); // key -> Set(values)
	const exclude = new Map();

	const tokens = String(input ?? "").match(/-?[\w]+:"[^"]*"|-?[\w]+:\S+|"[^"]+"|\S+/g) ?? [];

	for (const raw of tokens) {
		const negated = raw.startsWith("-");
		const token = negated ? raw.slice(1) : raw;
		const m = /^([\w]+):(.*)$/.exec(token);

		if (!m) {
			text.push(token.replace(/^"|"$/g, "").toLowerCase());
			continue;
		}

		const key = m[1].toLowerCase();
		const value = m[2].replace(/^"|"$/g, "").toLowerCase();
		if (!value) continue;

		const target = negated ? exclude : include;
		if (!target.has(key)) target.set(key, new Set());
		target.get(key).add(value);
	}

	return { text, include, exclude };
}

/** Puts a query back together, quoting values that need it. */
function buildQuery({ text, include, exclude }) {
	const parts = [...text];
	const emit = (map, prefix) => {
		for (const [key, values] of map) {
			for (const v of values) parts.push(`${prefix}${key}:${v.includes(" ") ? `"${v}"` : v}`);
		}
	};
	emit(include, "");
	emit(exclude, "-");
	return parts.join(" ");
}

/** Adds or removes one facet value, which is what a chip click does. */
function toggleFacet(query, key, value) {
	const parsed = parseQuery(query);
	const set = parsed.include.get(key) ?? new Set();
	const v = String(value).toLowerCase();
	if (set.has(v)) set.delete(v);
	else set.add(v);
	if (set.size) parsed.include.set(key, set);
	else parsed.include.delete(key);
	return buildQuery(parsed);
}

const isActive = (query, key, value) =>
	(parseQuery(query).include.get(key) ?? new Set()).has(String(value).toLowerCase());

/**
 * Applies a parsed query to a catalogue.
 *
 * A facet matches when ANY of its requested values is present (level:1 level:2
 * means "either"), and every named facet must match (level:1 school:evocation
 * means "both"). That is the behaviour people expect from faceted search, and
 * the one the help text promises.
 */
function runQuery(entries, parsed, config) {
	const { text, include, exclude } = parsed;

	const facetValues = (entry, key) => {
		const facet = config.facets.find((f) => f.key === key || (f.aliases ?? []).includes(key));
		if (!facet) return null;
		return [].concat(facet.values(entry) ?? []).map((v) => String(v).toLowerCase());
	};

	return entries.filter((entry) => {
		for (const term of text) {
			if (!config.searchText(entry).includes(term)) return false;
		}
		for (const [key, wanted] of include) {
			const have = facetValues(entry, key);
			// An unknown key filters nothing away rather than everything, so a typo
			// shows a full list instead of a blank one.
			if (have === null) continue;
			if (![...wanted].some((w) => have.includes(w))) return false;
		}
		for (const [key, unwanted] of exclude) {
			const have = facetValues(entry, key);
			if (have === null) continue;
			if ([...unwanted].some((w) => have.includes(w))) return false;
		}
		return true;
	});
}

/* ------------------------------------------------------------------ *
 * Catalogue definitions
 * ------------------------------------------------------------------ */

const SCHOOLS = {
	A: "Abjuration", C: "Conjuration", D: "Divination", E: "Enchantment",
	V: "Evocation", I: "Illusion", N: "Necromancy", T: "Transmutation",
};

/** A spell's casting time as one word, for filtering. */
function castingTag(time) {
	const first = [].concat(time ?? [])[0];
	if (!first) return null;
	const unit = String(first.unit ?? "").toLowerCase();
	if (unit === "bonus") return "bonus action";
	if (unit === "action" || unit === "reaction") return unit;
	return unit; // minute, hour
}

/** Broad buckets over the many specific item types, since "Weapon" is what people ask for. */
export function itemKind(item) {
	// A template has no type of its own; it is whatever it attaches to.
	if (item.isTemplate) return item.appliesTo?.length ? item.appliesTo : "item";
	const t = item.typeName ?? "";
	if (item.weapon || /Weapon/.test(t)) return "weapon";
	if (item.armor || /Armor/.test(t)) return "armor";
	if (item.type === "S") return "shield";
	if (/Potion/.test(t)) return "potion";
	if (/Scroll/.test(t)) return "scroll";
	// Ammunition and focuses are their own errand -- someone buying arrows or a
	// holy symbol should not have to dig through two hundred pieces of gear --
	// so they are checked before the general "Adventuring Gear" bucket swallows
	// them.
	if (/Ammunition/.test(t)) return "ammunition";
	if (/Spellcasting Focus|Ring|Rod|Wand|Staff/.test(t)) return "focus item";
	if (/Tools|Instrument|Gaming Set|Tool/.test(t)) return "tool";
	if (/Treasure|Trade/.test(t)) return "treasure";
	if (/Vehicle|Mount|Tack/.test(t)) return "transport";
	if (/Gear|Food|Explosive|Other/.test(t)) return "gear";
	return "other";
}

const CATALOGUES = {
	items: {
		id: "items",
		label: "Items",
		blurb: "Every weapon, suit of armour, tool and magic item in the loaded books.",
		// Equipment is loaded at boot; only the magic items and the variant text
		// they point at have to be fetched.
		load: () => Promise.all([ensure("magic-items"), ensure("magic-variants")]),

		/**
		 * Two thirds of the magic items are the same handful of enchantments
		 * applied to every weapon in the book: fifty-five rows of "+1 Longsword",
		 * "+1 Greataxe", "+1 Trident". Browsing that is useless, so by default the
		 * list shows the enchantment itself -- "+1 Weapon", once -- and the
		 * expansions stay available behind a toggle for anyone hunting a specific
		 * combination.
		 *
		 * The expansions are never removed from the database: a character who owns
		 * a +1 Longsword still needs its damage die and its attack bonus.
		 */
		all: (view) => {
			const oneOffs = (db.magicItems ?? []).filter((i) => !i.variantOf);
			if (view?.expandVariants) return [...(db.equipment ?? []), ...(db.magicItems ?? [])];
			const templates = (db.magicVariants ?? []).map((v) => ({
				...v,
				magic: true,
				isTemplate: true,
			}));
			return [...(db.equipment ?? []), ...oneOffs, ...templates];
		},

		// How many rows the collapse is hiding, for the toggle's label.
		hiddenCount: () => (db.magicItems ?? []).filter((i) => i.variantOf).length,

		searchText: (i) => `${i.name} ${i.blurb ?? ""} ${i.typeName ?? ""} ${(i.baseItemNames ?? []).join(" ")}`.toLowerCase(),
		open: (i) => (i.isTemplate
			? showVariantTemplate(i)
			: showReference(`item|${i.name}|${i.source ?? ""}`)),

		facets: [
			{
				key: "kind", label: "What it is", aliases: ["type"],
				values: (i) => itemKind(i),
			},
			{
				key: "rarity", label: "Rarity",
				order: ["none", "common", "uncommon", "rare", "very rare", "legendary", "artifact", "varies"],
				values: (i) => i.rarity ?? "none",
			},
			{
				key: "magic", label: "Magical",
				values: (i) => (i.magic ? "yes" : "no"),
			},
			{
				key: "attunement", label: "Attunement", aliases: ["attune"],
				values: (i) => (i.reqAttune ? "yes" : "no"),
			},
			{
				key: "form", label: "Form",
				values: (i) => (i.isTemplate ? "enchantment" : "specific"),
				display: (v) => (v === "enchantment" ? "Enchantment" : "Specific item"),
			},
			{
				key: "property", label: "Weapon properties",
				values: (i) => i.properties ?? [],
			},
			{
				key: "mastery", label: "Weapon mastery",
				values: (i) => i.mastery ?? [],
			},
			{
				key: "edition", label: "Rules",
				values: (i) => i.edition,
				display: (v) => (v === "2024" ? "2024" : "2014"),
			},
		],

		sorts: [
			{ id: "name", label: "Name", cmp: (a, b) => a.name.localeCompare(b.name) },
			{
				id: "rarity", label: "Rarity",
				cmp: (a, b) => {
					const order = ["none", "common", "uncommon", "rare", "very rare", "legendary", "artifact"];
					const r = (x) => { const i = order.indexOf(x.rarity ?? "none"); return i === -1 ? 99 : i; };
					return r(a) - r(b) || a.name.localeCompare(b.name);
				},
			},
			{
				id: "cost", label: "Cost",
				cmp: (a, b) => (b.costGp ?? -1) - (a.costGp ?? -1) || a.name.localeCompare(b.name),
			},
			{
				id: "weight", label: "Weight",
				cmp: (a, b) => (b.weight ?? -1) - (a.weight ?? -1) || a.name.localeCompare(b.name),
			},
		],

		meta: (i) => [
			// Both printings are in the list, so the edition has to be on the row:
			// two identical "Dagger — Melee Weapon, 1d4 piercing" rows are useless.
			i.edition,
			i.isTemplate
				? `any ${(i.appliesTo ?? ["item"]).join(" or ")}${i.baseCount ? ` (${i.baseCount})` : ""}`
				: null,
			i.typeName,
			i.rarity && i.rarity !== "none" ? i.rarity : null,
			i.reqAttune ? "attunement" : null,
			i.damage ? `${i.damage} ${i.damageType ?? ""}`.trim() : null,
			i.ac ? `AC ${i.ac}` : null,
			i.costGp != null ? `${i.costGp} gp` : null,
			i.source,
		].filter(Boolean),
	},

	spells: {
		id: "spells",
		label: "Spells",
		blurb: "Every spell, filterable by level, school, class list and casting time.",
		load: () => ensure("spells"),
		all: () => db.spells ?? [],
		searchText: (s) => `${s.name} ${s.blurb ?? ""}`.toLowerCase(),
		open: (s) => showSpell(s),

		facets: [
			{
				key: "level", label: "Level",
				order: ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"],
				values: (s) => String(s.level),
				display: (v) => (v === "0" ? "Cantrip" : v),
			},
			{
				key: "class", label: "Class list",
				values: (s) => s.classes ?? [],
			},
			{
				key: "school", label: "School",
				values: (s) => SCHOOLS[s.school] ?? s.school,
			},
			{
				key: "casting", label: "Casting time", aliases: ["time"],
				order: ["action", "bonus action", "reaction", "minute", "hour"],
				values: (s) => castingTag(s.time),
			},
			{
				key: "concentration", label: "Concentration", aliases: ["conc"],
				values: (s) => (s.concentration ? "yes" : "no"),
			},
			{
				key: "ritual", label: "Ritual",
				values: (s) => (s.ritual ? "yes" : "no"),
			},
			{
				key: "edition", label: "Rules",
				values: (s) => s.edition,
			},
		],

		sorts: [
			{ id: "name", label: "Name", cmp: (a, b) => a.name.localeCompare(b.name) },
			{
				id: "level", label: "Level",
				cmp: (a, b) => a.level - b.level || a.name.localeCompare(b.name),
			},
			{
				id: "school", label: "School",
				cmp: (a, b) => String(SCHOOLS[a.school] ?? a.school).localeCompare(SCHOOLS[b.school] ?? b.school)
					|| a.name.localeCompare(b.name),
			},
		],

		meta: (s) => [
			s.edition,
			s.level === 0 ? "Cantrip" : `Level ${s.level}`,
			SCHOOLS[s.school] ?? s.school,
			castingTag(s.time),
			s.concentration ? "concentration" : null,
			s.ritual ? "ritual" : null,
			(s.classes ?? []).slice(0, 4).join(", "),
		].filter(Boolean),
	},

	feats: {
		id: "feats",
		label: "Feats",
		blurb: "Origin feats, general feats, fighting styles and epic boons.",
		load: () => Promise.resolve(),
		all: () => db.feats ?? [],
		searchText: (f) => `${f.name} ${f.blurb ?? ""} ${f.prerequisite ?? ""}`.toLowerCase(),
		open: (f) => showReference(`feat|${f.name}|${f.source ?? ""}`),

		facets: [
			{
				key: "category", label: "Category", aliases: ["cat"],
				order: ["origin", "general", "fighting-style", "epic-boon", "d", "dg"],
				values: (f) => f.category,
				// The raw codes are 5etools shorthand and mean nothing to a player.
				display: (v) => ({
					"origin": "Origin", "general": "General",
					"fighting-style": "Fighting Style", "epic-boon": "Epic Boon",
					"d": "Dragonmark", "dg": "Dark Gift",
				}[v] ?? v),
			},
			{
				key: "prerequisite", label: "Prerequisite", aliases: ["prereq"],
				values: (f) => (f.prerequisite ? "yes" : "none"),
			},
			{
				key: "repeatable", label: "Repeatable",
				values: (f) => (f.repeatable ? "yes" : "no"),
			},
			{
				key: "edition", label: "Rules",
				values: (f) => f.edition,
			},
		],

		sorts: [
			{ id: "name", label: "Name", cmp: (a, b) => a.name.localeCompare(b.name) },
			{
				id: "category", label: "Category",
				cmp: (a, b) => String(a.category).localeCompare(String(b.category))
					|| a.name.localeCompare(b.name),
			},
		],

		meta: (f) => [
			f.category,
			f.prerequisite ? `requires ${f.prerequisite}` : null,
			f.repeatable ? "repeatable" : null,
			f.source,
		].filter(Boolean),
	},
};

export const catalogueIds = Object.keys(CATALOGUES);

/**
 * An enchantment, and everything it can be applied to.
 *
 * The rules text lives on the template and is shared by every combination, so
 * this is the one place it is worth reading. Each base item below opens the real
 * generated entry, which is what a character would actually carry.
 */
function showVariantTemplate(variant) {
	const combos = (db.magicItems ?? [])
		.filter((i) => i.variantOf === variant.id)
		.sort((a, b) => a.name.localeCompare(b.name));

	modal(variant.name, el("div", {}, [
		el("p.muted", {
			text: [
				"Enchantment",
				variant.rarity,
				variant.reqAttune ? "requires attunement" : null,
				variant.source,
			].filter(Boolean).join(" · "),
		}),

		rulesHtml(variant.html ?? variant.blurb ?? ""),

		combos.length
			? el("div.variant-targets", {}, [
				el("h4.variant-targets__head", {
					text: `Can be any of these ${combos.length}`,
				}),
				el("div.variant-targets__list", {}, combos.map((c) =>
					el("button.variant-target", {
						type: "button",
						title: `Open ${c.name}`,
						text: c.baseName ?? c.name,
						onclick: () => showReference(`item|${c.name}|${c.source ?? ""}`),
					}),
				)),
			])
			: el("p.muted", { text: "No base item in the loaded books matches this enchantment." }),
	]));
}

/* ------------------------------------------------------------------ *
 * The screen
 * ------------------------------------------------------------------ */

// Rendering six thousand rows freezes the page and helps nobody, so results are
// capped and the count says plainly what was left out.
const PAGE_SIZE = 150;

/**
 * Builds the compendium screen.
 *
 * `state` is kept per tab so switching between Items and Spells and back does
 * not lose a query someone spent a minute building.
 */
export function compendiumScreen({ tab = "items", onBack, onTabChange } = {}) {
	const tabState = compendiumScreen.state ??= {};

	const host = el("div.screen.screen--compendium");
	const body = el("div.compendium__body");

	const renderTab = async (id) => {
		const config = CATALOGUES[id];
		tabState[id] ??= { query: "", sort: config.sorts[0].id, limit: PAGE_SIZE, openFacets: true };
		onTabChange?.(id);

		host.replaceChildren(
			el("div.compendium__head", {}, [
				el("div", {}, [
					el("h2.screen__title", { text: "Reference" }),
					el("p.screen__hint", { text: config.blurb }),
				]),
				el("div.btn-row", {}, [
					onBack && el("button.btn", { type: "button", text: "← Characters", onclick: onBack }),
				].filter(Boolean)),
			]),

			el("div.compendium__tabs", {}, catalogueIds.map((other) =>
				el("button.compendium__tab", {
					type: "button",
					class: other === id ? "is-active" : "",
					text: CATALOGUES[other].label,
					onclick: () => renderTab(other),
				}),
			)),

			body,
		);

		body.replaceChildren(el("div.loading", {}, [
			el("div.loading__spinner"), el("p", { text: `Loading ${config.label.toLowerCase()}…` }),
		]));

		await config.load();
		renderCatalogue(body, config, tabState[id]);
	};

	renderTab(CATALOGUES[tab] ? tab : "items");
	return host;
}

/** Draws one catalogue: search box, chips, results. */
function renderCatalogue(host, config, view) {
	const entries = config.all(view);

	// Facet values and their counts, computed once against the whole catalogue.
	// Counting against the filtered set instead would make chips vanish as you
	// use them, which is disorienting when you are exploring.
	const facetIndex = new Map();
	for (const facet of config.facets) {
		const counts = new Map();
		for (const entry of entries) {
			for (const v of [].concat(facet.values(entry) ?? [])) {
				if (v == null || v === "") continue;
				const key = String(v);
				counts.set(key, (counts.get(key) ?? 0) + 1);
			}
		}
		const values = [...counts.entries()]
			.sort((a, b) => {
				if (facet.order) {
					const ai = facet.order.indexOf(a[0].toLowerCase());
					const bi = facet.order.indexOf(b[0].toLowerCase());
					if (ai !== -1 || bi !== -1) return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
				}
				return b[1] - a[1] || a[0].localeCompare(b[0]);
			});
		facetIndex.set(facet.key, values);
	}

	const results = el("div.compendium__results");
	const summary = el("p.compendium__summary");
	const chipHost = el("div.compendium__facets");

	const searchBox = el("input.search-input.compendium__search", {
		type: "search",
		value: view.query,
		placeholder: `Search ${config.label.toLowerCase()}, or type level:3 school:evocation…`,
		oninput: debounce((e) => {
			view.query = e.target.value;
			view.limit = PAGE_SIZE;
			draw();
		}, 180),
	});

	/** Chips edit the same query string the box holds, and stay in step with it. */
	const drawChips = () => {
		chipHost.replaceChildren(...config.facets.map((facet) => {
			const values = facetIndex.get(facet.key) ?? [];
			if (!values.length) return null;

			return el("div.facet", {}, [
				el("span.facet__label", { text: facet.label }),
				el("div.facet__chips", {}, values.map(([value, count]) => {
					const on = isActive(view.query, facet.key, value);
					return el("button.facet__chip", {
						type: "button",
						class: on ? "is-on" : "",
						title: `${facet.key}:${value} — ${count} ${count === 1 ? "entry" : "entries"}`,
						onclick: () => {
							view.query = toggleFacet(view.query, facet.key, value);
							view.limit = PAGE_SIZE;
							searchBox.value = view.query;
							draw();
						},
					}, [
						el("span", { text: facet.display ? facet.display(value) : value }),
						el("span.facet__count", { text: count }),
					]);
				})),
			]);
		}).filter(Boolean));
	};

	const draw = () => {
		const parsed = parseQuery(view.query);
		const matched = runQuery(entries, parsed, config);
		const sort = config.sorts.find((s) => s.id === view.sort) ?? config.sorts[0];
		matched.sort(sort.cmp);

		const shown = matched.slice(0, view.limit);

		summary.replaceChildren(...[
			el("span", {
				text: matched.length === entries.length
					? `${entries.length} ${config.label.toLowerCase()}`
					: `${matched.length} of ${entries.length}`,
			}),
			matched.length > shown.length
				? el("span.muted", { text: ` · showing the first ${shown.length}` })
				: null,
			view.query
				? el("button.link-btn", {
					type: "button", text: "clear",
					onclick: () => { view.query = ""; searchBox.value = ""; view.limit = PAGE_SIZE; draw(); },
				})
				: null,
		].filter(Boolean));

		results.replaceChildren(...(shown.length
			? [
				el("div.result-list", {}, shown.map((entry) =>
					el("button.result", {
						type: "button",
						onclick: () => config.open(entry),
					}, [
						el("span.result__name", { text: entry.name }),
						el("span.result__meta", { text: config.meta(entry).join(" · ") }),
					]),
				)),
				matched.length > shown.length && el("div.btn-row", {}, [
					el("button.btn", {
						type: "button",
						text: `Show ${Math.min(PAGE_SIZE, matched.length - shown.length)} more`,
						onclick: () => { view.limit += PAGE_SIZE; draw(); },
					}),
				]),
			].filter(Boolean)
			: [notice("Nothing matched. Try removing a filter, or check the search guide above.", "info")]));

		drawChips();
	};

	host.replaceChildren(
		searchHelp(config),

		el("div.compendium__controls", {}, [
			searchBox,
			// Collapsing the generated combinations is the default; this is the way
			// back to them.
			config.hiddenCount && el("button.btn.btn--small.compendium__expand", {
				type: "button",
				class: view.expandVariants ? "is-active" : "",
				text: view.expandVariants
					? "Group the +1s back up"
					: `Show all ${config.hiddenCount()} combinations`,
				title: view.expandVariants
					? "List each enchantment once instead of once per weapon"
					: "List every +1 Longsword, +1 Greataxe and so on individually",
				onclick: () => {
					view.expandVariants = !view.expandVariants;
					view.limit = PAGE_SIZE;
					renderCatalogue(host, config, view);
				},
			}),
			el("label.compendium__sort", {}, [
				el("span", { text: "Sort" }),
				el("select", {
					onchange: (e) => { view.sort = e.target.value; draw(); },
				}, config.sorts.map((s) =>
					el("option", { value: s.id, text: s.label, selected: view.sort === s.id }),
				)),
			]),
		].filter(Boolean)),

		chipHost,
		summary,
		results,
	);

	draw();
}

/**
 * The search guide.
 *
 * Collapsed by default and written against this catalogue's own facets, because
 * a generic explanation of faceted search helps nobody: what a player wants to
 * know is that `class:wizard` is a thing they can type here.
 */
function searchHelp(config) {
	const examples = {
		items: [
			["longsword", "anything with longsword in the name or description"],
			["kind:weapon property:finesse", "finesse weapons"],
			["magic:yes attunement:no rarity:rare", "rare magic items needing no attunement"],
			["kind:armor -edition:2014", "armour, 2024 printings only"],
		],
		spells: [
			["fireball", "by name"],
			["level:3 class:wizard", "3rd-level spells on the Wizard list"],
			["casting:\"bonus action\" concentration:no", "bonus-action spells that need no concentration"],
			["level:0 level:1 class:cleric", "cantrips or 1st-level Cleric spells"],
		],
		feats: [
			["category:origin", "origin feats"],
			["category:general prerequisite:none", "general feats anyone can take"],
			["edition:2024 repeatable:yes", "repeatable 2024 feats"],
		],
	}[config.id] ?? [];

	return el("details.compendium__help", {}, [
		el("summary", { text: "How to search" }),
		el("div.compendium__help-body", {}, [
			el("p", {
				text: "Type words to search names and descriptions. Type a tag as key:value to filter. "
					+ "Click the chips below to do the same thing without typing.",
			}),
			el("ul.compendium__rules", {}, [
				el("li", {}, [
					el("code", { text: "key:value" }),
					el("span", { text: " keeps only entries with that value." }),
				]),
				el("li", {}, [
					el("code", { text: "key:a key:b" }),
					el("span", { text: " means either one. Different keys must all match." }),
				]),
				el("li", {}, [
					el("code", { text: "-key:value" }),
					el("span", { text: " excludes instead." }),
				]),
				el("li", {}, [
					el("code", { text: 'key:"two words"' }),
					el("span", { text: " for values with a space, like very rare." }),
				]),
			]),
			examples.length > 0 && el("div.compendium__examples", {}, [
				el("h5", { text: "Try these" }),
				...examples.map(([q, what]) => el("p.compendium__example", {}, [
					el("code", { text: q }),
					el("span.muted", { text: ` — ${what}` }),
				])),
			]),
			el("p.muted", {
				text: `Tags available here: ${config.facets.map((f) => f.key).join(", ")}.`,
			}),
		].filter(Boolean)),
	]);
}
