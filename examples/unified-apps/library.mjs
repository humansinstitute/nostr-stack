import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import { finalizeEvent, getPublicKey, nip19, nip44 } from "nostr-tools";

export const namespace = "ambulando_apps_v1";
const key = "library";
export const digest = (data) => createHash("sha256").update(data).digest("hex");
export function check(ok, reason = "invalid library") {
	if (!ok) throw new Error(reason);
}
function fields(obj, required, optional = []) {
	check(
		obj &&
			Object.getPrototypeOf(obj) === Object.prototype &&
			required.every((k) => Object.hasOwn(obj, k)) &&
			Object.keys(obj).every(
				(k) => required.includes(k) || optional.includes(k),
			),
	);
}
const text = (s) =>
	typeof s === "string" && !!s.trim() && !/[\x00-\x1f]/.test(s);
function https(s) {
	check(text(s) && !/[\s\\]/.test(s));
	const u = new URL(s);
	check(u.protocol === "https:" && !u.username && !u.password && u.href === s);
	for (const k of u.searchParams.keys())
		check(
			!/(token|pass(word)?|secret|signature|credential|api[_-]?key|^key$|^sig$|^auth$|^code$)/i.test(
				k,
			),
			"sensitive URL",
		);
	check(
		!/(nsec1|token=|secret=|signature=|password=)/i.test(decodeURIComponent(s)),
		"sensitive URL",
	);
	return u;
}
export function definition(d) {
	fields(d, [
		"id",
		"kind",
		"ref",
		"name",
		"description",
		"thumbnail_url",
		"version",
		"publisher",
		"permissions",
	]);
	check(
		["web", "nsite", "builtin", "file", "napplet", "wapp", "github"].includes(
			d.kind,
		),
	);
	check(
		text(d.ref) &&
			d.id === d.kind + ":" + d.ref &&
			text(d.name) &&
			typeof d.description === "string",
	);
	if (d.kind === "web" || d.kind === "nsite") https(d.ref);
	const uuid = "[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}";
	if (d.kind === "file")
		check(new RegExp("^" + uuid + "/" + uuid + "$").test(d.ref));
	if (["wapp", "napplet"].includes(d.kind))
		check(new RegExp("^" + uuid + "/[a-zA-Z0-9._-]+$").test(d.ref));
	if (d.kind === "builtin")
		check(["goals", "workspace-report", "daily-metrics"].includes(d.ref));
	if (d.thumbnail_url !== null) https(d.thumbnail_url);
	check([d.version, d.publisher].every((v) => v === null || text(v)));
	check(
		Array.isArray(d.permissions) &&
			d.permissions.every(text) &&
			new Set(d.permissions).size === d.permissions.length,
	);
	if (d.kind === "github")
		check(
			/^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*){2}$/.test(d.ref) &&
				d.publisher === d.ref.split("/")[0] &&
				typeof d.version === "string" &&
				/^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(d.version),
		);
	return d;
}
function entry(e) {
	fields(e, ["definition", "overrides", "order", "state"]);
	const d = definition(e.definition),
		o = e.overrides;
	fields(o, [], ["name", "description", "destination", "thumbnail_url"]);
	if ("name" in o) check(text(o.name));
	if ("description" in o) check(typeof o.description === "string");
	if ("thumbnail_url" in o && o.thumbnail_url !== null) https(o.thumbnail_url);
	if ("destination" in o) {
		check(["web", "nsite"].includes(d.kind));
		https(o.destination);
	}
	check(
		Number.isSafeInteger(e.order) &&
			e.order >= 0 &&
			["active", "archived", "removed"].includes(e.state),
	);
}
export function ordered(entries, state = "active") {
	check(["active", "archived"].includes(state));
	return validate(entries)
		.filter((e) => e.state === state)
		.sort(
			(a, b) =>
				a.order - b.order ||
				Buffer.compare(
					Buffer.from(a.definition.id),
					Buffer.from(b.definition.id),
				),
		);
}
export function validate(entries) {
	check(Array.isArray(entries));
	entries.forEach(entry);
	check(new Set(entries.map((e) => e.definition.id)).size === entries.length);
	return entries;
}
// Candidates are normalized by each legacy reader. Never resolve conflicting intent by arrival time.
export function migrate(current, candidates) {
	const entries = structuredClone(validate(current)),
		review = [],
		groups = new Map();
	for (const c of candidates) {
		if (["default", "agent"].includes(c.intent)) continue;
		try {
			entry(c.entry);
		} catch {
			review.push(c);
			continue;
		}
		const id = c.entry.definition.id;
		if (!groups.has(id)) groups.set(id, []);
		groups.get(id).push(c);
	}
	for (const [id, group] of groups) {
		const old = entries.find((e) => e.definition.id === id);
		if (old?.state === "removed") continue;
		const candidate = old ?? group[0].entry;
		if (
			group.some(
				(c) =>
					c.intent !== "explicit" ||
					!equal(c.entry, candidate) ||
					c.entry.definition.kind === "napplet" ||
					(c.privateSite &&
						!(
							c.entry.definition.kind === "file" &&
							c.verifiedPrivateFile === true
						)),
			)
		)
			review.push(...group);
		else if (!old) entries.push(structuredClone(candidate));
	}
	return { entries, review };
}
export function encode(value) {
	validate(value.entries);
	const json = JSON.stringify(value);
	check(Buffer.byteLength(json) <= 65535, "library full");
	return json;
}
// Reference signer for synthetic accounts. Hosts use their protected account signer.
export function client(service, secret, request = fetch) {
	check(https(service + "/").origin === service);
	const pub = getPublicKey(secret),
		owner = nip19.npubEncode(pub);
	const binding = { schema: 1, service, owner, namespace, key };
	const conversation = nip44.v2.utils.getConversationKey(secret, pub);
	async function call(suffix, data) {
		const url = service + "/api/v4/user/private/" + namespace + suffix;
		const method = data ? "PUT" : "GET",
			body = JSON.stringify(data),
			tags = [
				["u", url],
				["method", method],
			];
		if (body) tags.push(["payload", digest(body)]);
		const event = finalizeEvent(
			{
				kind: 27235,
				created_at: Math.floor(Date.now() / 1000),
				content: "",
				tags,
			},
			secret,
		);
		const authorization =
			"Nostr " + Buffer.from(JSON.stringify(event)).toString("base64");
		const r = await request(url, {
			method,
			body,
			redirect: "error",
			headers: { authorization, "content-type": "application/json" },
		});
		check(r.status === 200, "private records " + r.status);
		return r.json();
	}
	function open(item) {
		check(
			item.key === key &&
				typeof item.revision === "string" &&
				/^[1-9]\d{0,17}$/.test(item.revision),
		);
		const value = JSON.parse(nip44.v2.decrypt(item.ciphertext, conversation));
		fields(value, [...Object.keys(binding), "revision", "op_id", "entries"]);
		check(
			Object.entries(binding).every(([k, v]) => value[k] === v) &&
				value.revision === item.revision &&
				typeof value.op_id === "string" &&
				/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value.op_id),
			"binding mismatch",
		);
		validate(value.entries);
		return value;
	}
	return {
		async read() {
			let cursor = "",
				found;
			do {
				const page = await call(cursor ? "?after=" + cursor : "");
				check(Array.isArray(page.items) && page.items.length <= 16);
				for (const item of page.items)
					if (item.key === key) {
						check(!found);
						found = open(item);
					}
				check(
					page.next_after === null ||
						(typeof page.next_after === "string" &&
							/^[a-z0-9][a-z0-9_-]{0,63}$/.test(page.next_after) &&
							page.next_after > cursor),
				);
				cursor = page.next_after;
			} while (cursor);
			return found ?? { ...binding, revision: "0", entries: [] };
		},
		async save(base, entries, op_id = randomUUID()) {
			check(Object.entries(binding).every(([k, v]) => base[k] === v));
			validate(entries);
			check(
				base.entries.every((old) =>
					entries.some((e) => e.definition.id === old.definition.id),
				),
				"retain tombstones",
			);
			check(
				typeof op_id === "string" &&
					/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(op_id),
			);
			const revision = String(BigInt(base.revision) + 1n);
			const ciphertext = nip44.v2.encrypt(
				encode({ ...binding, revision, op_id, entries }),
				conversation,
			);
			const result = await call("/" + key, {
				expected_revision: base.revision,
				ciphertext,
			});
			check(result.ciphertext === ciphertext);
			return open(result);
		},
	};
}

// Invoke only on the user's explicit Add or approved update. Identity stays stable.
export function choose(current, next, confirmed) {
	check(confirmed === true, "choice required");
	const entries = structuredClone(validate(current));
	const d = structuredClone(definition(next));
	const prior = entries.find((e) => e.definition.id === d.id);
	if (prior) {
		prior.definition = d;
		if (prior.state === "removed") prior.state = "active";
	} else {
		const order = entries.reduce((n, e) => Math.max(n, e.order + 1), 0);
		entries.push({ definition: d, overrides: {}, state: "active", order });
	}
	return validate(entries);
}
export function change(current, id, patch) {
	fields(patch, [], ["overrides", "state", "order"]);
	const entries = structuredClone(validate(current));
	const prior = entries.find((e) => e.definition.id === id);
	check(prior && prior.state !== "removed", "explicit add required");
	Object.assign(prior, structuredClone(patch));
	return validate(entries);
}
