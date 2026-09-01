/**
 * glossary.js - makes the highlighted terms in rules text clickable.
 *
 * The extractor tags every cross-reference as
 *   <span class="rr-ref" data-ref="skill|Insight|XPHB">Insight</span>
 * so a single delegated click handler can resolve the term against whichever
 * dataset owns it and pop the entry up, without every screen wiring its own
 * lookup. Datasets are pulled on demand, so clicking a spell name is the only
 * thing that ever loads the spell file.
 */

import { db, ensure, itemDescription } from "./data.js";
import { el, modal, rulesHtml, propertyChips } from "./ui.js";
import { statBlock, findCreature, creatureSubtitle, creatureRefLinks } from "./statblock.js";

/**
 * Which dataset answers each tag, and which lazily-loaded file backs it.
 * `list` runs after loading and returns the array to search.
 */
const RESOLVERS = {
	skill: { load: "reference", list: () => db.reference?.skills, kind: "Skill" },
	sense: { load: "reference", list: () => db.reference?.senses, kind: "Sense" },
	condition: { load: "reference", list: () => db.reference?.conditions, kind: "Condition" },
	status: { load: "reference", list: () => db.reference?.conditions, kind: "Condition" },
	disease: { load: "reference", list: () => db.reference?.diseases, kind: "Disease" },
	language: { load: "reference", list: () => db.reference?.languages, kind: "Language" },
	action: { load: "reference", list: () => db.reference?.actions, kind: "Action" },
	variantrule: { load: "reference", list: () => db.reference?.variantRules, kind: "Rule" },
	itemMastery: { load: "reference", list: () => db.reference?.itemMasteries, kind: "Weapon Mastery" },
	// Weapon properties (Finesse, Thrown, Light). 5etools has no inline tag for
	// these, so the app emits property|Name refs of its own.
	property: { load: "reference", list: () => db.reference?.itemProperties, kind: "Weapon Property" },

	spell: { load: "spells", list: () => db.spells, kind: "Spell" },
	feat: { load: null, list: () => db.feats, kind: "Feat" },
	background: { load: null, list: () => db.backgrounds, kind: "Background" },
	race: { load: null, list: () => db.species, kind: "Species" },
	class: { load: null, list: () => db.classes, kind: "Class" },
	optfeature: { load: "optional-features", list: () => db.optionalFeatures, kind: "Option" },
	creature: { load: "creatures", list: () => db.creatures, kind: "Creature" },
};

/** Items live across three files, so they get their own resolver. */
/**
 * Finds an item by name, preferring a printing.
 *
 * Most items appear in both the 2014 and 2024 books, so taking the first name
 * match meant a 2024 character's Mace opened the PHB entry. The requested
 * source wins; failing that the 2024 printing, which is the default the app is
 * built around.
 */
async function resolveItem(name, source) {
	if (!db.equipment) return null;

	const match = (list) => {
		const hits = (list ?? []).filter((i) => i.name.toLowerCase() === name.toLowerCase());
		if (!hits.length) return null;
		return hits.find((i) => source && i.source?.toLowerCase() === source.toLowerCase())
			?? hits.find((i) => i.edition === "2024")
			?? hits[0];
	};

	const gear = match(db.equipment);
	if (gear) return { entry: gear, kind: "Equipment" };

	await Promise.all([ensure("magic-items"), ensure("magic-variants")]);
	const item = match(db.magicItems);
	if (item) return { entry: item, kind: item.magic ? "Magic Item" : "Equipment" };

	return null;
}

/** Class and subclass features are nested inside the class records. */
function resolveClassFeature(name) {
	for (const cls of db.classes ?? []) {
		for (const block of cls.levels ?? []) {
			const f = (block.features ?? []).find((x) => x.name.toLowerCase() === name.toLowerCase());
			if (f) return { entry: { ...f, source: `${cls.name} ${f.level}` }, kind: "Class Feature" };
		}
		for (const sub of cls.subclasses ?? []) {
			for (const block of sub.levels ?? []) {
				const f = (block.features ?? []).find((x) => x.name.toLowerCase() === name.toLowerCase());
				if (f) return { entry: { ...f, source: `${sub.name} ${f.level}` }, kind: "Subclass Feature" };
			}
		}
	}
	return null;
}

/**
 * Resolve one reference. Prefers an entry from the matching source book, then
 * the same edition, then anything with the right name -- so a 2024 character
 * clicking "Insight" gets the 2024 wording where it exists.
 */
export async function lookup(tag, name, source) {
	if (tag === "item") return resolveItem(name, source);
	if (tag === "classFeature" || tag === "subclassFeature") return resolveClassFeature(name);

	const resolver = RESOLVERS[tag];
	if (!resolver) return null;

	if (resolver.load) await ensure(resolver.load);
	const list = resolver.list() ?? [];

	const byName = list.filter((x) => x.name?.toLowerCase() === name.toLowerCase());
	if (!byName.length) return null;

	const entry = byName.find((x) => x.source === source)
		?? byName.find((x) => x.edition === "2024")
		?? byName[0];

	return { entry, kind: resolver.kind };
}

/* ------------------------------------------------------------------ *
 * Spells
 *
 * One renderer, used by the spell pickers, the sheet's prepared list, and any
 * mention of a spell in rules text -- so "Fireball" shows the same card
 * wherever it is clicked.
 * ------------------------------------------------------------------ */

const SPELL_SCHOOLS = {
	A: "Abjuration", C: "Conjuration", D: "Divination", E: "Enchantment",
	V: "Evocation", I: "Illusion", N: "Necromancy", T: "Transmutation",
};

/** "1 action", "1 bonus action", "10 minutes". */
function castingTime(time) {
	if (!Array.isArray(time) || !time.length) return null;
	return time.map((t) => {
		const unit = t.unit === "bonus" ? "bonus action" : t.unit;
		const base = `${t.number ?? 1} ${unit}${(t.number ?? 1) > 1 ? "s" : ""}`;
		return t.condition ? `${base} (${t.condition})` : base;
	}).join(" or ");
}

/** "Self", "60 feet", "Self (20-foot radius)". */
function spellRange(range) {
	if (!range) return null;
	if (typeof range === "string") return range;
	const dist = range.distance;
	if (!dist) return range.type ?? null;
	if (dist.type === "self") return "Self";
	if (dist.type === "touch") return "Touch";
	if (dist.type === "sight") return "Sight";
	if (dist.type === "unlimited") return "Unlimited";
	const amount = dist.amount != null ? `${dist.amount} ` : "";
	return `${amount}${dist.type ?? ""}`.trim();
}

/** "V, S, M (a ball of bat guano)". */
function spellComponents(components) {
	if (!components) return null;
	const parts = [];
	if (components.v) parts.push("V");
	if (components.s) parts.push("S");
	if (components.m) {
		const m = typeof components.m === "object" ? components.m.text : components.m;
		parts.push(`M (${m})`);
	}
	return parts.join(", ") || null;
}

/** "Instantaneous", "1 minute", "Up to 1 hour (Concentration)". */
function spellDuration(duration) {
	if (!Array.isArray(duration) || !duration.length) return null;
	return duration.map((d) => {
		if (d.type === "instant") return "Instantaneous";
		if (d.type === "permanent") return `Until ${(d.ends ?? ["dispelled"]).join(" or ")}`;
		if (d.type === "special") return "Special";
		const amount = d.duration?.amount;
		const unit = d.duration?.type;
		const base = amount != null ? `${amount} ${unit}${amount > 1 ? "s" : ""}` : (unit ?? "");
		const upTo = d.duration?.upTo ? "Up to " : "";
		return `${upTo}${base}${d.concentration ? " (Concentration)" : ""}`.trim();
	}).join(", ");
}

/** The full spell card. */
export function spellDetail(sp) {
	if (!sp) return el("p.muted", { text: "Spell not found in the loaded database." });

	const school = SPELL_SCHOOLS[sp.school] ?? sp.school;
	const headline = [
		sp.level === 0 ? `${school} cantrip` : `Level ${sp.level} ${school}`,
		sp.ritual ? "Ritual" : null,
	].filter(Boolean).join(" · ");

	const line = (label, value) =>
		value ? el("div.sb-line", {}, [
			el("span.sb-line__label", { text: label }),
			el("span.sb-line__value", { text: value }),
		]) : null;

	return el("div.spell-detail", {}, [
		el("p.muted", { text: `${headline} · ${sp.source}` }),
		el("div.sb-core", {}, [
			line("Casting Time", castingTime(sp.time)),
			line("Range", spellRange(sp.range)),
			line("Components", spellComponents(sp.components)),
			line("Duration", spellDuration(sp.duration)),
			line("Classes", (sp.classesDetailed ?? []).map((c) => c.name).join(", ")
				|| (sp.classes ?? []).join(", ")),
		].filter(Boolean)),
		rulesHtml(sp.html),
		sp.higherLevel ? rulesHtml(sp.higherLevel) : null,
		// Summoning spells link straight to the stat block they conjure.
		creatureRefLinks(sp.creatureRefs),
	].filter(Boolean));
}

/**
 * Opens a spell. Accepts a spell object or a name/id, loading the spell file
 * first if a name was given before it was needed.
 */
export async function showSpell(spellOrName) {
	if (spellOrName && typeof spellOrName === "object") {
		modal(spellOrName.name, spellDetail(spellOrName));
		return;
	}

	// Resolve BEFORE opening, so the window is titled "Fireball" rather than the
	// raw id "fireball--xphb".
	await ensure("spells");
	const found = (db.spells ?? []).find(
		(sp) => sp.id === spellOrName
			|| sp.name.toLowerCase() === String(spellOrName).toLowerCase(),
	);
	modal(found?.name ?? String(spellOrName), spellDetail(found));
}

/** Builds the modal body for a resolved entry. */
function renderEntry(entry, kind, tag) {
	if (tag === "creature") {
		const creature = findCreature(entry.id) ?? entry;
		return statBlock(creature);
	}
	// Spells get the full card: casting time, range, components, duration.
	if (tag === "spell") return spellDetail(entry);

	const meta = [
		kind,
		entry.level != null && tag === "spell"
			? (entry.level === 0 ? "Cantrip" : `Level ${entry.level}`)
			: null,
		entry.school,
		entry.ability ? entry.ability.toUpperCase() : null,
		entry.rarity,
		entry.category,
		entry.cr != null ? creatureSubtitle(entry) : null,
		entry.source,
	].filter(Boolean).join(" · ");

	return el("div", {}, [
		el("p.muted", { text: meta }),
		rulesHtml(tag === "item" ? itemDescription(entry) : (entry.html ?? entry.blurb ?? "")),
		entry.higherLevel ? rulesHtml(entry.higherLevel) : null,
		// Items carry their numbers outside the prose.
		tag === "item" ? itemStats(entry) : null,
	].filter(Boolean));
}

/**
 * How a piece of armour or a shield actually works, in a sentence.
 *
 * The books put this in the armour table's surrounding rules rather than on each
 * item, so the extracted entries carry the numbers and no prose at all -- a
 * Chain Mail popover showed "AC 16" and nothing about Dexterity not applying.
 *
 * Generating the sentence from the numbers is better than copying the prose
 * anyway: it says what THIS item does, including the Dexterity cap and the
 * Strength requirement, rather than describing a category.
 */
const ARMOR_KINDS = {
	LA: {
		name: "Light armour",
		ac: (ac) => `Armour Class ${ac} + your Dexterity modifier.`,
		don: "1 minute to don, 1 minute to doff.",
	},
	MA: {
		name: "Medium armour",
		ac: (ac) => `Armour Class ${ac} + your Dexterity modifier, to a maximum of +2.`,
		don: "5 minutes to don, 1 minute to doff.",
	},
	HA: {
		name: "Heavy armour",
		ac: (ac) => `Armour Class ${ac}. Your Dexterity modifier does not apply.`,
		don: "10 minutes to don, 5 minutes to doff.",
	},
};

export function describeArmor(item) {
	if (!item) return null;

	if (item.type === "S") {
		return [
			`A shield adds ${item.ac ?? 2} to your Armour Class while you hold it.`,
			"You can benefit from only one shield at a time, and holding one takes a hand.",
			"Takes an action to don or doff.",
		].join(" ");
	}

	const kind = ARMOR_KINDS[item.type];
	if (!kind || !item.armor) return null;

	const parts = [`${kind.name}. ${kind.ac(item.ac ?? 10)}`];
	if (item.strengthRequirement) {
		parts.push(`Requires Strength ${item.strengthRequirement}; without it your speed drops by 10 feet.`);
	}
	if (item.stealthDisadvantage) {
		parts.push("You have Disadvantage on Dexterity (Stealth) checks while wearing it.");
	}
	parts.push(kind.don);
	return parts.join(" ");
}

function itemStats(item) {
	const rows = [
		["Cost", item.costGp != null ? `${item.costGp} gp` : null],
		["Weight", item.weight ? `${item.weight} lb` : null],
		["Damage", item.damage ? `${item.damage} ${item.damageType ?? ""}`.trim() : null],
		["Versatile", item.versatileDamage],
		["AC", item.ac],
		// Properties and masteries render as chips below, not as flat text.
		["Mastery", null],
		["Attunement", item.reqAttune ? "required" : null],
	].filter(([, v]) => v != null && v !== "");

	const chips = propertyChips(item.properties, item.mastery, item.edition);
	const armour = describeArmor(item);
	if (!rows.length && !chips && !armour) return null;

	return el("div", {}, [
		armour && el("p.item-armour-note", { text: armour }),
		el("div.sb-core", {}, [
		...rows.map(([label, value]) =>
			el("div.sb-line", {}, [
				el("span.sb-line__label", { text: label }),
				el("span.sb-line__value", { text: String(value) }),
			]),
		),
		chips && el("div.sb-line", {}, [
			el("span.sb-line__label", { text: "Properties" }),
			el("span.sb-line__value", {}, [chips]),
		]),
		].filter(Boolean)),
	].filter(Boolean));
}

/** Opens the entry a reference points at, or explains why it cannot. */
/* ------------------------------------------------------------------ *
 * Weapon masteries
 * ------------------------------------------------------------------ */

/**
 * Every weapon that carries a given mastery.
 *
 * The database records this the other way round -- each weapon names its
 * mastery -- so the index is built by walking the weapons. It is worth doing:
 * "which weapons have Sap?" is the question you actually ask at the table, and
 * the books only answer "what does Sap do?".
 *
 * Magic items are skipped: they inherit their base weapon's mastery, so
 * including them would bury Longsword under two hundred +1 Longswords.
 */
export function weaponsWithMastery(masteryName, edition = "2024") {
	const wanted = String(masteryName).toLowerCase();
	const seen = new Set();
	const out = [];

	for (const item of db.equipment ?? []) {
		if (!item.weapon) continue;
		if (item.edition && item.edition !== edition) continue;
		if (!(item.mastery ?? []).some((m) => String(m).toLowerCase() === wanted)) continue;
		const key = item.name.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);

		const note = (item.masteryNotes ?? [])
			.find((n) => String(n.mastery).toLowerCase() === wanted)?.note;
		out.push({
			name: item.name,
			id: item.id,
			// Carried so the weapon's popover opens the printing this list was
			// filtered to, rather than whichever edition happens to match first.
			source: item.source,
			category: item.weaponCategory,
			ranged: item.type === "R",
			damage: [item.damage, item.damageType].filter(Boolean).join(" "),
			note,
		});
	}

	// Simple before martial, then alphabetical: that is how the weapon table reads.
	const rank = (c) => (c === "simple" ? 0 : c === "martial" ? 1 : 2);
	return out.sort((a, b) => rank(a.category) - rank(b.category) || a.name.localeCompare(b.name));
}

/** All masteries for an edition, in the order the rules list them. */
export async function allMasteries(edition = "2024") {
	await ensure("reference");
	return (db.reference?.itemMasteries ?? [])
		.filter((m) => !m.edition || m.edition === edition)
		.sort((a, b) => a.name.localeCompare(b.name));
}

/** The weapon list shown under a mastery's rules text. */
function masteryWeaponList(masteryName, edition) {
	const weapons = weaponsWithMastery(masteryName, edition);
	if (!weapons.length) {
		return el("p.muted", { text: "No weapon in the loaded database has this mastery." });
	}

	const group = (label, list) => (list.length
		? el("div.mastery-group", {}, [
			el("h5.mastery-group__label", { text: label }),
			el("div.mastery-weapons", {}, list.map((w) =>
				el("span.mastery-weapon", {}, [
					// The weapon opens too, so one popover leads to the next.
					el("span.rr-ref.mastery-weapon__name", {
						dataset: { ref: `item|${w.name}|${w.source ?? ""}` },
						role: "button", tabindex: "0",
						title: `${w.damage || "no damage listed"} — click to read`,
						text: w.name,
					}),
					w.ranged && el("span.mastery-weapon__tag", { text: "ranged" }),
					w.note && el("span.mastery-weapon__note", { text: w.note, title: w.note }),
				].filter(Boolean)),
			)),
		])
		: null);

	return el("div.mastery-weapon-index", {}, [
		el("h4.mastery-weapon-index__head", {
			text: `Weapons with ${masteryName} (${weapons.length})`,
		}),
		group("Simple", weapons.filter((w) => w.category === "simple")),
		group("Martial", weapons.filter((w) => w.category === "martial")),
		group("Other", weapons.filter((w) => w.category !== "simple" && w.category !== "martial")),
	].filter(Boolean));
}

/**
 * The full mastery reference: all eight, what each does, and which weapons have
 * them.
 *
 * This is the page the Weapon Mastery feature needs and the book does not
 * provide in one place.
 */
export async function showMasteryIndex(edition = "2024") {
	const body = el("div", {}, [el("p.muted", { text: "Loading…" })]);
	const close = modal("Weapon masteries", body);

	const masteries = await allMasteries(edition);
	if (!masteries.length) {
		body.replaceChildren(el("p", {
			text: "Weapon masteries are a 2024 rule, and none are in the loaded database.",
		}));
		return close;
	}

	body.replaceChildren(
		el("p.muted", {
			text: "A mastery is a bonus effect a weapon gives you, if your class lets you use that weapon's mastery. Each one below lists the weapons that carry it.",
		}),
		el("div.mastery-index", {}, masteries.map((m) =>
			el("details.mastery-index__item", {}, [
				el("summary.mastery-index__summary", {}, [
					el("span.mastery-index__name", { text: m.name }),
					el("span.mastery-index__count", {
						text: `${weaponsWithMastery(m.name, edition).length} weapons`,
					}),
				]),
				el("div.mastery-index__body", {}, [
					rulesHtml(m.html ?? m.blurb ?? ""),
					masteryWeaponList(m.name, edition),
				]),
			]),
		)),
	);
	return close;
}

export async function showReference(refValue) {
	const [tag, name, source] = String(refValue).split("|");
	// The mastery index is a page of our own rather than a database entry, so it
	// needs no name after the tag.
	if (tag === "masteryIndex") return showMasteryIndex(name || "2024");

	// The Weapon Mastery feature links "mastery properties" as a variant rule,
	// but 5etools keeps no entry under that name, so the link led nowhere. The
	// index below is a better answer than the rule text would have been anyway:
	// it lists every mastery and the weapons that carry it.
	if (tag === "variantrule" && /weapon mastery|mastery propert/i.test(name)) {
		return showMasteryIndex(source === "PHB" ? "2014" : "2024");
	}
	if (!tag || !name) return;

	// Show something immediately: some lookups need to fetch a data file.
	const body = el("div", {}, [el("p.muted", { text: "Looking up…" })]);
	const close = modal(name, body);

	let found = null;
	try {
		found = await lookup(tag, name, source);
	} catch (err) {
		console.error("Glossary lookup failed:", err);
	}

	if (found?.entry) {
		body.replaceChildren(renderEntry(found.entry, found.kind, tag));
		// "What does Sap do?" is only half the question; the other half is which
		// weapons have it, so both go in the one popover.
		if (tag === "itemMastery") {
			body.append(masteryWeaponList(found.entry.name, found.entry.edition ?? "2024"));
			body.append(el("div.btn-row", {}, [
				el("button.btn.btn--small", {
					type: "button", text: "All masteries",
					onclick: () => showMasteryIndex(found.entry.edition ?? "2024"),
				}),
			]));
		}
	} else {
		body.replaceChildren(el("div", {}, [
			el("p", { text: `No entry for "${name}" in the loaded database.` }),
			el("p.muted", {
				text: `Referenced as a ${tag}${source ? ` from ${source}` : ""}. `
					+ "Some reference categories (deities, hazards, tables) are not part of a "
					+ "character-creation database, so they are not extracted.",
			}),
		]));
	}
	return close;
}

/**
 * One delegated listener for the whole page, so references work inside modals
 * and re-rendered screens without any re-binding.
 */
export function installGlossary(root = document) {
	root.addEventListener("click", (e) => {
		const ref = e.target.closest?.(".rr-ref[data-ref]");
		if (!ref) return;
		e.preventDefault();
		e.stopPropagation();
		showReference(ref.dataset.ref);
	});

	// Keyboard access: references are focusable via the CSS/markup below.
	root.addEventListener("keydown", (e) => {
		if (e.key !== "Enter" && e.key !== " ") return;
		const ref = e.target.closest?.(".rr-ref[data-ref]");
		if (!ref) return;
		e.preventDefault();
		showReference(ref.dataset.ref);
	});
}
