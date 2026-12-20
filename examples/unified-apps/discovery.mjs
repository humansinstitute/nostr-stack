import { isDeepStrictEqual as equal } from "node:util";
import { check, definition, digest } from "./library.mjs";

export const offerType = {
	key: "ambulando_app_offers_v1",
	label: "App offers",
	access: { read: "members", write: "admins" },
	fields: [
		{ key: "definition", label: "Definition", type: "text", required: true },
	],
};
// Only consume a freshly authorized catalogue and its matching records.
export function offers(workspace, type, rows) {
	check(
		type.workspace_id === workspace &&
			type.key === offerType.key &&
			equal(type.access, offerType.access) &&
			equal(type.fields, offerType.fields),
		"untrusted catalogue",
	);
	const seen = new Set();
	return rows.map((row) => {
		check(
			row.workspace_id === workspace &&
				row.type_key === type.key &&
				typeof row.values.definition === "string" &&
				row.values.definition.length <= 10000,
		);
		const d = definition(JSON.parse(row.values.definition));
		if (["file", "napplet", "wapp"].includes(d.kind))
			check(d.ref.startsWith(workspace + "/"), "foreign workspace");
		check(!seen.has(d.id), "duplicate offer");
		seen.add(d.id);
		return d;
	});
}
export function offerValues(d) {
	const value = JSON.stringify(definition(d));
	check(value.length <= 10000);
	return { values: { definition: value } };
}

// Pin comes from an independently approved client distribution.
export function catalogue(bytes, pin, platform) {
	check(digest(bytes) === pin, "unapproved catalogue");
	const doc = JSON.parse(
		new TextDecoder("utf8", { fatal: true }).decode(bytes),
	);
	check(
		doc.schema === 1 &&
			Array.isArray(doc.releases) &&
			typeof platform === "string" &&
			platform.length > 0,
	);
	const seen = new Set();
	return doc.releases
		.map((r) => {
			const d = definition(r.definition);
			check(
				d.kind === "github" &&
					typeof r.commit === "string" &&
					/^[a-f0-9]{40}$/.test(r.commit) &&
					typeof r.sha256 === "string" &&
					/^[a-f0-9]{64}$/.test(r.sha256),
			);
			check(
				typeof r.path === "string" &&
					r.path.endsWith(".html") &&
					r.path.split("/").every((p) => /^[\w-][\w.-]*$/.test(p)),
			);
			check(
				Array.isArray(r.platforms) &&
					r.platforms.every((p) => typeof p === "string" && p.length),
			);
			const id = d.id + "@" + d.version;
			check(!seen.has(id), "duplicate release");
			seen.add(id);
			return r;
		})
		.filter((r) => r.platforms.includes(platform));
}
export async function verifiedDownload({
	bytes,
	pin,
	platform,
	selected,
	confirm,
	request = fetch,
}) {
	const r = catalogue(bytes, pin, platform).find((r) =>
		equal(r.definition, selected),
	);
	check(
		r && r.definition.permissions.length === 0,
		"release or permission denied",
	);
	check((await confirm(structuredClone(r))) === true, "consent required");
	const [org, repo] = r.definition.ref.split("/");
	const url =
		"https://raw.githubusercontent.com/" +
		[org, repo, r.commit, r.path].join("/");
	const response = await request(url, {
		redirect: "error",
		credentials: "omit",
		referrerPolicy: "no-referrer",
	});
	check(
		response.status === 200 &&
			!response.redirected &&
			response.url === url &&
			response.body,
		"download failed",
	);
	const chunks = [];
	let size = 0;
	for await (const chunk of response.body) {
		size += chunk.length;
		check(size <= 524288, "oversize");
		chunks.push(chunk);
	}
	const data = Buffer.concat(chunks);
	check(size > 0 && digest(data) === r.sha256, "release digest mismatch");
	staticDocument(data);
	return data;
}

// Deliberately narrow, inert HTML profile. No attributes, URLs or executable content.
// Hosts still isolate the resulting document in a sandbox with networking disabled.
export function staticDocument(data) {
	const html = new TextDecoder("utf8", { fatal: true }).decode(data);
	check(
		!html.includes("\0") &&
			/^<!doctype html>\s*<html>.*<\/html>\s*$/is.test(html),
		"invalid document",
	);
	const stack = [];
	for (const token of html.slice(15).split("<").slice(1)) {
		const match =
			/^(\/?)(html|head|title|body|main|section|article|p|h[1-6]|strong|em|ul|ol|li|div|span|pre|code|br|hr)>/i.exec(
				token,
			);
		check(match, "unsupported markup");
		const tag = match[2].toLowerCase();
		if (match[1]) check(stack.pop() === tag, "unbalanced markup");
		else if (!["br", "hr"].includes(tag)) stack.push(tag);
	}
	check(stack.length === 0, "incomplete markup");
	return html;
}
