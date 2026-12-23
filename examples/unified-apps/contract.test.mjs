import { test, expect } from "bun:test";
import { generateSecretKey, getPublicKey, nip19 } from "nostr-tools";
import postgres from "postgres";
import { Hono } from "hono";
import { setDb, closeDb } from "../../src/db";
import { privateRecordsRouter } from "../../src/routes/private-records";
import {
	orgAllowed,
	validateOrgType,
	validateOrgValues,
} from "../../src/services/org-data";
import fixtures from "./fixtures.json";
import { ordered, choose, change } from "./library.mjs";
import { staticDocument } from "./discovery.mjs";
import sample from "./entry.json";
import { client, migrate, digest, encode, validate } from "./library.mjs";
import {
	offerType,
	offerValues,
	offers,
	catalogue,
	verifiedDownload,
} from "./discovery.mjs";

test("shared vectors and launch boundaries", async () => {
	const entries = fixtures.snapshot.entries;
	expect(validate(entries)[0]).toEqual(sample);
	expect(ordered(entries, "archived")).toEqual([sample]);
	expect(ordered(entries).length).toBe(entries.length - 2);
	expect(fixtures.offerType).toEqual(offerType);
	expect(fixtures.offer).toEqual(offerValues(sample.definition));
	const pin =
		"4d40c29976b0ea0e488ae9c002aaf22f867f31e9d6b9a3e8e535979d7300df4c";
	expect(
		catalogue(
			await Bun.file(new URL("./catalogue.json", import.meta.url)).bytes(),
			pin,
			"mac",
		),
	).toEqual([]);
	for (const entry of entries.filter((e) =>
		["napplet", "file"].includes(e.definition.kind),
	))
		expect(
			migrate([], [{ intent: "explicit", privateSite: true, entry }]).review
				.length,
		).toBe(1);
	for (const tag of [
		"script",
		"img src=x",
		"p onclick=x",
		"meta http-equiv=refresh",
		"iframe",
	])
		expect(() =>
			staticDocument(Buffer.from("<!doctype html><html><" + tag + "></html>")),
		).toThrow();
});
const explicit = { intent: "explicit", entry: sample };
test("migration is opt-in, repeatable and preserves both sides of ambiguity", () => {
	const inputs = [
		explicit,
		explicit,
		{ intent: "default", entry: sample },
		{ intent: "agent", entry: sample },
	];
	expect(migrate([], inputs.slice(2)).entries).toEqual([]);
	const first = migrate([], inputs);
	expect(first).toEqual({ entries: [sample], review: [] });
	expect(migrate(first.entries, inputs)).toEqual(first);
	const other = { intent: "explicit", entry: { ...sample, state: "active" } };
	expect(migrate([], [explicit, other])).toEqual({
		entries: [],
		review: [explicit, other],
	});
	expect(migrate(first.entries, [other])).toEqual({
		entries: first.entries,
		review: [other],
	});
	expect(
		migrate([], [{ intent: "unknown", entry: sample }]).review.length,
	).toBe(1);
	expect(() => validate([sample, sample])).toThrow();
	const credentialed = new URL("https://example.org/");
	credentialed.username = "example";
	credentialed.password = "dummy";
	expect(() =>
		validate([
			{
				...sample,
				overrides: { destination: credentialed.href },
			},
		]),
	).toThrow();
});
test("offers require matching scope, administrator writes, member read and no implicit add", () => {
	const type = { ...validateOrgType(offerType), workspace_id: "one" };
	const member = {
		permissions: { "org_data.read": true, "org_data.write": true },
	};
	expect(orgAllowed(member, type, "read")).toBe(true);
	expect(orgAllowed(member, type, "write")).toBe(false);
	expect(orgAllowed({ permissions: {} }, type, "read")).toBe(false);
	expect(
		orgAllowed(
			{ permissions: { ...member.permissions, "org_data.schema": true } },
			type,
			"write",
		),
	).toBe(true);
	const row = {
		workspace_id: "one",
		type_key: type.key,
		...offerValues(sample.definition),
	};
	validateOrgValues(type, row.values);
	expect(offers("one", type, [row])).toEqual([sample.definition]);
	expect(() => offers("two", type, [row])).toThrow();
	expect(() =>
		offers("one", { ...type, access: { read: "members", write: "members" } }, [
			row,
		]),
	).toThrow();
	expect(() => offers("one", type, [row, row])).toThrow();
});
test("approved direct release pins code, compatibility, permissions and consent", async () => {
	const data = Buffer.from(
		"<!doctype html><html><body><p>Fixture</p></body></html>",
	);
	const selected = {
		...sample.definition,
		kind: "github",
		id: "github:demo/apps/example",
		ref: "demo/apps/example",
		publisher: "demo",
		version: "1.0.0",
		permissions: [],
	};
	const commit = "a".repeat(40);
	const release = {
		definition: selected,
		commit,
		path: "release/app.html",
		sha256: digest(data),
		platforms: ["mac"],
	};
	const bytes = Buffer.from(JSON.stringify({ schema: 1, releases: [release] }));
	const pin = digest(bytes);
	const url =
		"https://raw.githubusercontent.com/demo/apps/" +
		commit +
		"/release/app.html";
	const options = {
		bytes,
		pin,
		platform: "mac",
		selected,
		confirm: async () => true,
		request: async (target) => ({ url: target, status: 200, body: [data] }),
	};
	expect(await verifiedDownload(options)).toEqual(data);
	const restricted = { ...selected, permissions: ["camera"] };
	const changed = Buffer.from(
		JSON.stringify({
			schema: 1,
			releases: [{ ...release, definition: restricted }],
		}),
	);
	await expect(
		verifiedDownload({
			...options,
			selected: restricted,
			bytes: changed,
			pin: digest(changed),
		}),
	).rejects.toThrow("permission denied");
	expect(() => catalogue(Buffer.from("{}"), pin, "mac")).toThrow();
	for (const delta of [
		{ platform: "ios" },
		{ selected: { ...selected, permissions: ["camera"] } },
		{ confirm: async () => false },
		{ request: async () => ({ url, status: 200, body: [Buffer.from("bad")] }) },
	]) {
		await expect(verifiedDownload({ ...options, ...delta })).rejects.toThrow();
	}
});
const port = Number(process.env.UNIFIED_TEST_PORT);
test.skipIf(!port || port === 5432)(
	"signed independent devices with real NStack router and disposable Postgres",
	async () => {
		const sql = postgres({
			host: "127.0.0.1",
			port,
			username: "postgres",
			password: "postgres",
			database: "postgres",
			max: 1,
		});
		setDb(sql);
		try {
			await sql.unsafe(
				"CREATE TEMP TABLE user_workspace_keys(user_npub text,ws_key_npub text,active boolean,revoked_at timestamptz,ws_key_epoch int,registered_at timestamptz)",
			);
			const schema = await Bun.file(
				new URL("../../src/schema/private-records.sql", import.meta.url),
			).text();
			await sql.unsafe(
				schema.replace("CREATE TABLE IF NOT EXISTS", "CREATE TEMP TABLE"),
			);
			const app = new Hono().route(
				"/api/v4/user/private",
				privateRecordsRouter,
			);
			const service = "https://example.org";
			const api = (url, init) => app.request(url, init);
			const secret = generateSecretKey(),
				a = client(service, secret, api),
				b = client(service, secret, api);
			const start = await a.read();
			const saved = await a.save(start, [sample]);
			expect(await b.read()).toEqual(saved);
			await sql`INSERT INTO account_private_records(owner_npub,namespace,key,ciphertext)
SELECT owner_npub,namespace,'a'||i,ciphertext FROM account_private_records CROSS JOIN generate_series(1,16) i WHERE key='library'`;
			expect(await b.read()).toEqual(saved);
			await expect(
				client("https://other.example.org", secret, api).read(),
			).rejects.toThrow("binding mismatch");
			const other = client(service, generateSecretKey(), api);
			expect((await other.read()).entries).toEqual([]);
			await expect(other.save(saved, [sample])).rejects.toThrow();
			const ws = generateSecretKey();
			await sql`INSERT INTO user_workspace_keys VALUES(${saved.owner},${nip19.npubEncode(getPublicKey(ws))},true,null,1,now())`;
			await expect(client(service, ws, api).read()).rejects.toThrow("403");
			const restore = await b.save(saved, [
				{ ...sample, state: "active", order: 0 },
			]);
			await expect(a.save(saved, [sample])).rejects.toThrow("409");
			expect(await a.read()).toEqual(restore);
			await expect(a.save(restore, [])).rejects.toThrow();
			const removed = await a.save(restore, [{ ...sample, state: "removed" }]);
			expect(migrate((await b.read()).entries, [explicit]).entries).toEqual(
				removed.entries,
			);
			const raw = await sql`SELECT ciphertext FROM account_private_records`;
			expect(raw[0].ciphertext.includes("example.org")).toBe(false);
			await sql`UPDATE account_private_records SET revision=revision+1`;
			await expect(b.read()).rejects.toThrow("binding mismatch");
			const full = structuredClone(removed);
			full.entries[0].overrides.description = "x".repeat(
				65535 - Buffer.byteLength(encode(full)),
			);
			expect(Buffer.byteLength(encode(full))).toBe(65535);
			const large = await other.save(await other.read(), full.entries);
			expect(await other.read()).toEqual(large);
			full.entries[0].overrides.description += "😀";
			await expect(other.save(large, full.entries)).rejects.toThrow(
				"library full",
			);
			expect(await other.read()).toEqual(large);
		} finally {
			await closeDb();
		}
	},
);

test("only explicit choice adds or revives and publisher updates preserve edits", () => {
	const d = sample.definition;
	expect(() => choose([], d, false)).toThrow();
	const added = choose([], d, true);
	const old = change(added, d.id, {
		overrides: sample.overrides,
		order: 3,
		state: "archived",
	});
	const update = choose(old, { ...d, name: "Updated" }, true);
	expect(update[0].overrides).toEqual(sample.overrides);
	expect(update[0].state).toBe("archived");
	expect(update[0].order).toBe(3);
	expect(ordered(update)).toEqual([]);
	const removed = change(update, d.id, { state: "removed" });
	expect(() => change(removed, d.id, { state: "active" })).toThrow();
	expect(ordered(choose(removed, d, true))).toHaveLength(1);
	expect(old).toEqual([sample]);
});
