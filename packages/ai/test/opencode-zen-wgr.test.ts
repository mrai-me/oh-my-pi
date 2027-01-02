import { afterEach, describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { tryAcquireFileLock } from "@oh-my-pi/pi-utils";
import {
	resetOpenCodeZenWgrForTesting,
	rotateOpenCodeZenWgr,
	setOpenCodeZenWgrRunnerForTesting,
} from "../src/utils/opencode-zen-wgr";
import { transportFetch } from "../src/utils/transport-fetch";
import type { FetchImpl, TransportActivity } from "../src/types";
import { modelFixture } from "./helpers/uai9";

function zenModel(provider = "opencode-zen") {
	return modelFixture({
		id: "deepseek-v4.1-flash-free",
		api: "openai-completions",
		provider,
		baseUrl: "https://opencode.ai/zen/v1",
	});
}

afterEach(async () => {
	await resetOpenCodeZenWgrForTesting();
});

function lockTargetPath(): string {
	const uid = typeof process.getuid === "function" ? process.getuid() : "user";
	return path.join(os.tmpdir(), `omp-opencode-zen-wgr-${uid}`);
}

describe("OpenCode Zen 429 network rotation", () => {
	it("runs wgr next --until-ok and replays the request after a Zen 429", async () => {
		let rotations = 0;
		setOpenCodeZenWgrRunnerForTesting(async () => {
			rotations += 1;
			return { exitCode: 0, output: "" };
		});
		const requests: Array<{ method?: string; body?: string }> = [];
		const fetch: FetchImpl = async (_input, init) => {
			requests.push({ method: init?.method, body: String(init?.body ?? "") });
			return requests.length === 1 ? new Response("limited", { status: 429 }) : new Response("ok");
		};

		const response = await transportFetch(zenModel(), fetch)("https://opencode.ai/zen/v1/chat/completions", {
			method: "POST",
			body: '{"model":"deepseek-v4.1-flash-free"}',
		});

		expect(response.status).toBe(200);
		expect(await response.text()).toBe("ok");
		expect(rotations).toBe(1);
		expect(requests).toEqual([
			{ method: "POST", body: '{"model":"deepseek-v4.1-flash-free"}' },
			{ method: "POST", body: '{"model":"deepseek-v4.1-flash-free"}' },
		]);
	});
	it("keeps rotating until the Zen request succeeds and reports the running command", async () => {
		let rotations = 0;
		setOpenCodeZenWgrRunnerForTesting(async () => {
			rotations += 1;
			return { exitCode: 0, output: "" };
		});
		let requests = 0;
		const fetch: FetchImpl = async () => {
			requests += 1;
			return requests < 3 ? new Response("limited", { status: 429 }) : new Response("ok");
		};
		const activities: Array<TransportActivity | undefined> = [];

		const response = await transportFetch(zenModel(), fetch, undefined, undefined, activity =>
			activities.push(activity),
		)("https://opencode.ai/zen/v1/chat/completions", { method: "POST" });

		expect(response.status).toBe(200);
		expect(requests).toBe(3);
		expect(rotations).toBe(2);
		expect(activities).toHaveLength(4);
		expect(activities[0]?.label.endsWith("next --until-ok")).toBe(true);
		expect(activities[1]).toBeUndefined();
		expect(activities[2]?.label).toBe(activities[0]?.label);
		expect(activities[3]).toBeUndefined();
	});

	it("leaves non-Zen 429 responses untouched", async () => {
		let rotations = 0;
		setOpenCodeZenWgrRunnerForTesting(async () => {
			rotations += 1;
			return { exitCode: 0, output: "" };
		});
		let requests = 0;
		const fetch: FetchImpl = async () => {
			requests += 1;
			return new Response("limited", { status: 429 });
		};

		const response = await transportFetch(zenModel("openai"), fetch)("https://api.openai.com/v1/chat/completions", {
			method: "POST",
		});

		expect(response.status).toBe(429);
		expect(await response.text()).toBe("limited");
		expect(rotations).toBe(0);
		expect(requests).toBe(1);
	});

	it("returns the original 429 body when rotation fails", async () => {
		setOpenCodeZenWgrRunnerForTesting(async () => ({ exitCode: 1, output: "sudo: a password is required" }));
		let requests = 0;
		const fetch: FetchImpl = async () => {
			requests += 1;
			return new Response("limited", { status: 429 });
		};

		const response = await transportFetch(zenModel(), fetch)("https://opencode.ai/zen/v1/chat/completions", {
			method: "POST",
		});

		expect(response.status).toBe(429);
		expect(await response.text()).toBe("limited");
		expect(requests).toBe(1);
	});

	it("stops rotating when the request is aborted before a replay", async () => {
		const controller = new AbortController();
		setOpenCodeZenWgrRunnerForTesting(async () => {
			controller.abort();
			return { exitCode: 0, output: "" };
		});
		let requests = 0;
		const fetch: FetchImpl = async () => {
			requests += 1;
			return new Response("limited", { status: 429 });
		};

		await expect(
			transportFetch(zenModel(), fetch)("https://opencode.ai/zen/v1/chat/completions", {
				method: "POST",
				signal: controller.signal,
			}),
		).rejects.toThrow();
		expect(requests).toBe(1);
	});

	it("skips rotation immediately while another session holds the OS lease", async () => {
		let rotations = 0;
		setOpenCodeZenWgrRunnerForTesting(async () => {
			rotations += 1;
			return { exitCode: 0, output: "" };
		});
		const held = tryAcquireFileLock(lockTargetPath());
		expect(held).not.toBeNull();
		try {
			expect(await rotateOpenCodeZenWgr()).toBe(false);
			expect(rotations).toBe(0);
		} finally {
			held?.release();
		}

		expect(await rotateOpenCodeZenWgr()).toBe(true);
		expect(rotations).toBe(1);
	});

	it("shares one rotation among concurrent callers in the same process", async () => {
		const gate = Promise.withResolvers<void>();
		let rotations = 0;
		setOpenCodeZenWgrRunnerForTesting(async () => {
			rotations += 1;
			await gate.promise;
			return { exitCode: 0, output: "" };
		});

		const first = rotateOpenCodeZenWgr();
		const second = rotateOpenCodeZenWgr();
		gate.resolve();

		expect(await Promise.all([first, second])).toEqual([true, true]);
		expect(rotations).toBe(1);
		expect(await rotateOpenCodeZenWgr()).toBe(true);
		expect(rotations).toBe(2);
	});
});
