import * as os from "node:os";
import * as path from "node:path";
import { $env, type FileLockHandle, logger, tryAcquireFileLock } from "@oh-my-pi/pi-utils";
import { raceSignal } from "../auth/abort";
import type { TransportActivity } from "../types";

/**
 * Set while a wgr child (and the `omp` probe it spawns) runs, so the probe
 * skips rotation instead of trying to acquire the same gate while wgr waits
 * for it. The non-blocking OS lease below covers child environments where
 * sudo strips the env: a probe sees the lease held and skips rotation instead
 * of waiting on its parent.
 */
const ROTATION_ENV = "OMP_OPENCODE_ZEN_WGR_ACTIVE";

const WGR_ARGS = ["next", "--until-ok"] as const;
const LOCK_NAME = "omp-opencode-zen-wgr";

export interface WgrResult {
	exitCode: number;
	output: string;
}

export type WgrRunner = (signal?: AbortSignal) => Promise<WgrResult>;

let runner: WgrRunner = runWgrNextUntilOk;
let activeRotation: Promise<boolean> | undefined;

function lockTargetPath(): string {
	const uid = typeof process.getuid === "function" ? process.getuid() : "user";
	return path.join(os.tmpdir(), `${LOCK_NAME}-${uid}`);
}

interface WgrInvocation {
	readonly argv: string[];
	readonly label: string;
}

function resolveWgrInvocation(): WgrInvocation | undefined {
	const direct = Bun.which("wgr") ?? Bun.which("wgrotate");
	if (direct) {
		return { argv: [direct, ...WGR_ARGS], label: `${path.basename(direct)} ${WGR_ARGS.join(" ")}` };
	}
	const fish = Bun.which("fish");
	if (fish) {
		return { argv: [fish, "-c", `wgrotate ${WGR_ARGS.join(" ")}`], label: `wgrotate ${WGR_ARGS.join(" ")}` };
	}
	return undefined;
}

function wgrActivityLabel(): string {
	return resolveWgrInvocation()?.label ?? `wgr ${WGR_ARGS.join(" ")}`;
}

function reportActivity(
	onActivity: ((activity: TransportActivity | undefined) => void) | undefined,
	activity: TransportActivity | undefined,
): void {
	try {
		onActivity?.(activity);
	} catch (error) {
		logger.debug("opencode-zen: wgr activity observer threw", { error: String(error) });
	}
}

async function runWgrNextUntilOk(signal?: AbortSignal): Promise<WgrResult> {
	const invocation = resolveWgrInvocation();
	if (!invocation) return { exitCode: 127, output: "wgr (or wgrotate) not found in PATH" };
	const child = Bun.spawn(invocation.argv, {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, [ROTATION_ENV]: "1" },
		signal,
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout as ReadableStream<Uint8Array>).text(),
		new Response(child.stderr as ReadableStream<Uint8Array>).text(),
		child.exited,
	]);
	return {
		exitCode,
		output: [stdout.trim(), stderr.trim()].filter(Boolean).join("\n"),
	};
}

async function runRotation(signal?: AbortSignal): Promise<boolean> {
	let lock: FileLockHandle | null;
	try {
		lock = tryAcquireFileLock(lockTargetPath());
	} catch (error) {
		logger.warn("opencode-zen: could not check wgr lock; skipping rotation", { error: String(error) });
		return false;
	}
	if (!lock) return false;
	try {
		const result = await runner(signal);
		if (result.exitCode !== 0) {
			logger.warn("opencode-zen: wgr next --until-ok failed; keeping the original 429", {
				exitCode: result.exitCode,
				output: result.output.slice(-512),
			});
			return false;
		}
		logger.debug("opencode-zen: wgr next --until-ok completed");
		return true;
	} catch (error) {
		if (signal?.aborted) throw error;
		logger.warn("opencode-zen: wgr next --until-ok could not run", { error: String(error) });
		return false;
	} finally {
		lock.release();
	}
}

/**
 * Rotate the active tunnel with `wgr next --until-ok`. Returns true when the
 * rotation command succeeded and the caller may replay its request. Concurrent
 * callers in this process share one rotation; another process holding the
 * non-blocking OS lease makes callers skip immediately instead of waiting, so
 * a child probe whose sudo environment lost the active marker cannot deadlock
 * against the rotation it runs under. `onActivity` receives the running
 * command while the rotation waits and `undefined` once it ends.
 */
export async function rotateOpenCodeZenWgr(
	signal?: AbortSignal,
	onActivity?: (activity: TransportActivity | undefined) => void,
): Promise<boolean> {
	if (process.platform === "win32" || $env[ROTATION_ENV] === "1") return false;
	reportActivity(onActivity, { label: wgrActivityLabel(), startedAt: Date.now() });
	try {
		if (activeRotation) return await raceSignal(activeRotation, signal, "opencode-zen network rotation aborted");
		const rotation = runRotation(signal);
		activeRotation = rotation;
		void rotation.then(
			() => {
				if (activeRotation === rotation) activeRotation = undefined;
			},
			() => {
				if (activeRotation === rotation) activeRotation = undefined;
			},
		);
		return await raceSignal(rotation, signal, "opencode-zen network rotation aborted");
	} finally {
		reportActivity(onActivity, undefined);
	}
}

/** Test seam: replace the `wgr` process with a deterministic runner. */
export function setOpenCodeZenWgrRunnerForTesting(next: WgrRunner | undefined): void {
	runner = next ?? runWgrNextUntilOk;
}

/** Test seam: restore the real runner and drop in-process rotation state. */
export async function resetOpenCodeZenWgrForTesting(): Promise<void> {
	runner = runWgrNextUntilOk;
	activeRotation = undefined;
}
