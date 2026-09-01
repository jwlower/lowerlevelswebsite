/**
 * share.js - a character as a link.
 *
 * The whole character is squeezed into the URL itself, so passing one to a
 * friend needs no account, no server and no upload: they open the link and the
 * character is there. On a LAN, or over a chat window, that is the fastest
 * possible handoff.
 *
 * How it is built, and why:
 *
 *   JSON -> deflate-raw -> base64url -> the URL FRAGMENT
 *
 * `CompressionStream` is built into the browser, so this costs no library. It
 * matters: a loaded level 9 Wizard is 4,600 characters of JSON, which deflates
 * to about 1,100 bytes and lands at roughly 1,500 characters of link -- inside
 * the ~2,000 that every browser and chat client handles safely. Uncompressed it
 * would be over 6,000 and would start getting truncated.
 *
 * The payload rides in the fragment (`#c=...`) rather than the query string
 * because fragments are never sent to the server. Nothing about anyone's
 * character reaches a web log, which is the right default even on a LAN.
 *
 * Everything decoded here is UNTRUSTED: it arrived in a URL that anyone could
 * have written. See decodeCharacter for what that means in practice.
 */

import { el, modal, notice, toast, closeAllModals } from "./ui.js";
import * as state from "./state.js";

/** Well beyond any real character, and small enough to refuse instantly. */
const MAX_ENCODED_CHARS = 200_000;
/** A decompression bomb guard: no honest character is anywhere near this. */
const MAX_DECODED_BYTES = 2_000_000;

/* ------------------------------------------------------------------ *
 * base64url
 * ------------------------------------------------------------------ */

// Plain base64 uses + / =, which are all awkward in a URL.
const toBase64Url = (bytes) => {
	let binary = "";
	for (const b of bytes) binary += String.fromCharCode(b);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

const fromBase64Url = (text) => {
	const padded = text.replace(/-/g, "+").replace(/_/g, "/")
		.padEnd(Math.ceil(text.length / 4) * 4, "=");
	const binary = atob(padded);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
};

/* ------------------------------------------------------------------ *
 * Encoding
 * ------------------------------------------------------------------ */

async function deflate(bytes) {
	const stream = new Blob([bytes]).stream()
		.pipeThrough(new CompressionStream("deflate-raw"));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function inflate(bytes) {
	const stream = new Blob([bytes]).stream()
		.pipeThrough(new DecompressionStream("deflate-raw"));
	const buf = await new Response(stream).arrayBuffer();
	if (buf.byteLength > MAX_DECODED_BYTES) throw new Error("That link is implausibly large.");
	return new Uint8Array(buf);
}

/**
 * Strips what should not travel.
 *
 * The id is dropped so an incoming character never overwrites one the recipient
 * already has, and the timestamps are dropped because they will be set fresh on
 * import. Mid-session bookkeeping goes too: nobody wants to receive a friend's
 * spent hit dice.
 */
function forSharing(char) {
	const {
		id, createdAt, updatedAt,
		hp, spellSlotsUsed, pactSlotsUsed, resourcesUsed, hitDiceUsed, lastRest,
		...rest
	} = char;

	return {
		...rest,
		// Keep the maximum-HP adjustments, drop the current state.
		hp: { current: null, temp: 0, overrideMax: hp?.overrideMax ?? null, bonusMax: hp?.bonusMax ?? 0, adjustBy: 1 },
	};
}

/** The character as a base64url payload. */
export async function encodeCharacter(char) {
	const json = JSON.stringify(forSharing(char));
	return toBase64Url(await deflate(new TextEncoder().encode(json)));
}

/** A full link that opens this character in the recipient's creator. */
export async function shareLink(char) {
	const payload = await encodeCharacter(char);
	const base = `${location.origin}${location.pathname}`;
	return `${base}#c=${payload}`;
}

/* ------------------------------------------------------------------ *
 * Decoding
 * ------------------------------------------------------------------ */

/**
 * Turns a payload back into a character.
 *
 * This is the trust boundary. The payload came out of a URL, so it is treated
 * as hostile input: it is size-capped before and after decompression, parsed
 * with JSON.parse (never evaluated), and then pushed through state.migrate,
 * which merges it onto a fresh character and therefore drops any key the app
 * does not know about. A malformed or malicious link fails with a message
 * rather than corrupting the roster.
 */
export async function decodeCharacter(payload) {
	if (typeof payload !== "string" || !payload) throw new Error("Empty link.");
	if (payload.length > MAX_ENCODED_CHARS) throw new Error("That link is implausibly large.");
	if (!/^[A-Za-z0-9\-_]+$/.test(payload)) throw new Error("That link is not a character.");

	const json = new TextDecoder().decode(await inflate(fromBase64Url(payload)));
	const parsed = JSON.parse(json);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("That link is not a character.");
	}

	// A fresh identity, so importing never clobbers an existing character.
	const now = new Date().toISOString();
	return state.migrate({
		...sanitiseShape(parsed),
		id: crypto.randomUUID(),
		createdAt: now,
		updatedAt: now,
	});
}

/** array | object | primitive -- enough to tell a usable value from a hostile one. */
const kindOf = (v) => (Array.isArray(v) ? "array" : v !== null && typeof v === "object" ? "object" : "primitive");

/**
 * Keeps only the fields a character actually has, each of the right shape.
 *
 * `migrate` merges an incoming object onto a fresh character, which fixes
 * missing fields but not wrong ones: a link claiming `classes: "not an array"`
 * survived the merge and then took the roster down with
 * "(char.classes ?? []).reduce is not a function". Anything arriving from
 * somebody else's URL has to be checked, not merely defaulted.
 *
 * A blank character is the schema, so this needs no list of its own and cannot
 * drift as fields are added.
 */
function sanitiseShape(incoming) {
	const template = state.newCharacter();
	const clean = {};

	for (const [key, fallback] of Object.entries(template)) {
		if (!(key in incoming)) continue;
		const value = incoming[key];
		// A field of the wrong shape is dropped, and migrate restores the default.
		if (kindOf(value) !== kindOf(fallback)) continue;
		clean[key] = value;
	}
	// Anything not in the template is not part of a character, so it is not kept.
	return clean;
}

/* ------------------------------------------------------------------ *
 * The share dialog
 * ------------------------------------------------------------------ */

export async function shareDialog(char) {
	let link;
	try {
		link = await shareLink(char);
	} catch (err) {
		modal("Share", notice(`Could not build a link: ${err.message}`, "warn"));
		return;
	}

	const field = el("input.share-dialog__link", {
		type: "text",
		value: link,
		readonly: true,
		onclick: (e) => e.target.select(),
	});

	// Roughly where browsers and chat clients start truncating.
	const tooLong = link.length > 8000;

	modal(`Share ${char.name || "this character"}`, el("div.share-dialog", {}, [
		el("p", {
			text: "The whole character is inside this link. Anyone who opens it gets a copy — no account, no upload, nothing stored anywhere.",
		}),
		field,
		el("p.share-dialog__size", {
			text: `${link.length.toLocaleString()} characters`
				+ (tooLong ? " — long enough that some chat apps may cut it. Use Export JSON instead." : ""),
			class: tooLong ? "is-warn" : "",
		}),

		el("div.btn-row", {}, [
			el("button.btn.btn--primary", {
				type: "button",
				text: "Copy link",
				onclick: async () => {
					try {
						await navigator.clipboard.writeText(link);
						toast("Link copied.");
					} catch {
						// Clipboard access needs a secure origin; select it instead.
						field.select();
						toast("Press Ctrl+C to copy.");
					}
				},
			}),
			// Phones get the native share sheet, which is the point on a phone.
			navigator.share && el("button.btn", {
				type: "button",
				text: "Share…",
				onclick: () => navigator.share({
					title: char.name || "D&D character",
					text: `${char.name || "A character"} — Lower Levels`,
					url: link,
				}).catch(() => {}),
			}),
		].filter(Boolean)),

		el("p.muted", {
			text: "The character travels in the part of the address after the #, which browsers never send to a server.",
		}),
	]));
}

/* ------------------------------------------------------------------ *
 * Receiving
 * ------------------------------------------------------------------ */

/** The payload in the current URL, if there is one. */
export const incomingPayload = () => {
	const m = /[#&]c=([A-Za-z0-9\-_]+)/.exec(location.hash);
	return m ? m[1] : null;
};

/** Takes the payload back out of the address bar once it has been dealt with. */
export const clearIncoming = () => {
	history.replaceState(null, "", location.pathname + location.search);
};

/**
 * Offers an incoming shared character.
 *
 * Deliberately a preview with a button rather than a silent import: opening a
 * link should never quietly add things to someone's roster.
 */
export async function offerIncoming(payload, { onImported } = {}) {
	let char;
	try {
		char = await decodeCharacter(payload);
	} catch (err) {
		clearIncoming();
		modal("Shared character", notice(
			`This link could not be read. ${err.message}`,
			"warn",
		));
		return;
	}

	const summary = [
		char.classes?.length
			? char.classes.map((c) => `Level ${c.levels}`).join(" / ")
			: null,
		char.edition ? `${char.edition} rules` : null,
	].filter(Boolean).join(" · ");

	modal("Someone shared a character", el("div", {}, [
		el("h3.share-import__name", { text: char.name || "Unnamed character" }),
		summary && el("p.muted", { text: summary }),
		el("p", { text: "Adding it makes your own copy. Nothing you change affects theirs." }),
		el("div.btn-row", {}, [
			el("button.btn.btn--primary", {
				type: "button",
				text: "Add to my characters",
				onclick: () => {
					state.saveCharacter(char);
					clearIncoming();
					closeAllModals();
					toast(`${char.name || "Character"} added.`);
					onImported?.(char);
				},
			}),
			el("button.btn", {
				type: "button",
				text: "No thanks",
				onclick: () => { clearIncoming(); closeAllModals(); },
			}),
		]),
	].filter(Boolean)));
}
