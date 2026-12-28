import { afterEach, describe, expect, test, vi } from "bun:test";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import { diskAuthFixture, oauthCredential } from "./helpers/uai1";

const PROVIDER = "unit-oauth-identity";

describe("AuthStorage.oauth.identity", () => {
	const fixture = diskAuthFixture();
	afterEach(() => vi.restoreAllMocks());

	test("returns undefined without OAuth credentials", () => {
		expect(fixture.auth.oauth.identity(PROVIDER)).toBeUndefined();
	});

	test("carries accountId, email, and projectId from the active credential", async () => {
		await fixture.auth.credentials.set(PROVIDER, [
			oauthCredential("a", {
				accountId: "acc-a",
				email: "a@example.com",
				projectId: "gcp-project-a",
			}),
		]);
		expect(fixture.auth.oauth.identity(PROVIDER)).toEqual({
			accountId: "acc-a",
			email: "a@example.com",
			projectId: "gcp-project-a",
		});
	});

	test("drops empty-string fields and returns undefined when no field survives", async () => {
		await fixture.auth.credentials.set(PROVIDER, [
			oauthCredential("a", {
				accountId: "",
				email: "",
			}),
		]);
		expect(fixture.auth.oauth.identity(PROVIDER)).toBeUndefined();
	});

	test("follows the session-sticky credential across rotation", async () => {
		const storage = fixture.auth;
		const sessionId = "session-identity-test";
		await storage.credentials.set(PROVIDER, [
			oauthCredential("a", {
				accountId: "acc-a",
				email: "a@example.com",
			}),
			oauthCredential("b", {
				accountId: "acc-b",
				email: "b@example.com",
			}),
		]);
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, credentials) => {
			const credential = credentials[provider];
			if (!credential) return null;
			return { newCredentials: credential, apiKey: credential.access };
		});

		const firstKey = await storage.keys.get(PROVIDER, sessionId);
		const firstIdentity = storage.oauth.identity(PROVIDER, sessionId);
		expect(firstIdentity?.accountId).toBeDefined();
		// Identity must describe the credential the session is actually using.
		expect(firstIdentity?.accountId).toBe(firstKey === "access-a" ? "acc-a" : "acc-b");

		const invalidated = await storage.limits.invalidateMatching(PROVIDER, firstKey ?? "", { sessionId });
		expect(invalidated).toBe(true);
		const retryKey = await storage.keys.get(PROVIDER, sessionId);
		expect(retryKey).not.toBe(firstKey);
		const rotatedIdentity = storage.oauth.identity(PROVIDER, sessionId);
		expect(rotatedIdentity?.accountId).toBe(retryKey === "access-a" ? "acc-a" : "acc-b");
	});

	test("config override suppresses OAuth identity attribution", async () => {
		await fixture.auth.credentials.set(PROVIDER, [
			oauthCredential("a", {
				accountId: "acc-a",
				email: "a@example.com",
			}),
		]);
		expect(fixture.auth.oauth.identity(PROVIDER)?.accountId).toBe("acc-a");

		fixture.auth.keys.setConfig(PROVIDER, "gateway-bearer");
		// With an explicit bearer in play the session is not using OAuth, so no
		// account may be reported as "in use".
		expect(fixture.auth.oauth.identity(PROVIDER)).toBeUndefined();
	});

	test("removes one stored OAuth credential without clearing sibling accounts", async () => {
		await fixture.auth.credentials.set(PROVIDER, [
			oauthCredential("a", {
				accountId: "acc-a",
				email: "a@example.com",
			}),
			oauthCredential("b", {
				accountId: "acc-b",
				email: "b@example.com",
			}),
		]);
		const before = fixture.auth.credentials.list(PROVIDER);
		const target = before.find(row => row.credential.type === "oauth" && row.credential.accountId === "acc-a");
		if (!target) throw new Error("missing target credential");

		const removed = await fixture.auth.credentials.removeById(PROVIDER, target.id);

		expect(removed).toBe(true);
		const after = fixture.auth.credentials.list(PROVIDER);
		expect(after.map(row => (row.credential.type === "oauth" ? row.credential.accountId : ""))).toEqual(["acc-b"]);
		expect(await fixture.auth.credentials.removeById(PROVIDER, target.id)).toBe(false);
	});

	test("serializes concurrent removeById and storeLoginApiKey calls so cache state never clobbers", async () => {
		await fixture.auth.credentials.set(PROVIDER, [
			oauthCredential("a", { accountId: "acc-a", email: "a@example.com" }),
			oauthCredential("b", { accountId: "acc-b", email: "b@example.com" }),
			oauthCredential("c", { accountId: "acc-c", email: "c@example.com" }),
		]);
		const initial = fixture.auth.credentials.list(PROVIDER);
		const idA = initial.find(row => row.credential.type === "oauth" && row.credential.accountId === "acc-a")!.id;
		const idB = initial.find(row => row.credential.type === "oauth" && row.credential.accountId === "acc-b")!.id;

		// Add async store latency so unserialized pre-await snapshots would overwrite each other.
		const originalDelete = fixture.store.deleteAuthCredential.bind(fixture.store);
		vi.spyOn(fixture.store, "deleteAuthCredential").mockImplementation(async (id, cause) => {
			await Bun.sleep(15);
			return originalDelete(id, cause);
		});
		const originalUpsert = fixture.store.upsertAuthCredential.bind(fixture.store);
		vi.spyOn(fixture.store, "upsertAuthCredential").mockImplementation(async (provider, credential) => {
			await Bun.sleep(10);
			return originalUpsert(provider, credential);
		});

		const [removedA, removedB] = await Promise.all([
			fixture.auth.credentials.removeById(PROVIDER, idA),
			fixture.auth.credentials.removeById(PROVIDER, idB),
			fixture.auth.credentials.upsert(PROVIDER, {
				type: "api_key",
				key: "sk-concurrent-login",
				source: "login",
			}),
		]);

		expect(removedA).toBe(true);
		expect(removedB).toBe(true);
		const remaining = fixture.auth.credentials.list(PROVIDER);
		expect(
			remaining.map(row =>
				row.credential.type === "oauth" ? `oauth:${row.credential.accountId}` : `key:${row.credential.key}`,
			),
		).toEqual(["oauth:acc-c", "key:sk-concurrent-login"]);
	});
});
