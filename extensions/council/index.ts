import { getModel } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createAgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { execFile as execFileCallback } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);

type CouncilWorkerConfig = {
	name: string;
	provider: string;
	model: string;
	thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
};

type CouncilConfig = {
	workers: number;
	planningRounds: number;
	iterationRounds: number;
	artifactRoot: string;
	readWrite: "ask" | "always" | "never";
	workerModels: CouncilWorkerConfig[];
};

type WorkerSpec = {
	id: string;
	name: string;
	provider: string;
	modelId: string;
	thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
	cwd: string;
	artifactDir: string;
	artifactPath: string;
	worktreePath?: string;
};

type WorkerHandle = {
	spec: WorkerSpec;
	prompt(text: string): Promise<string>;
	dispose(): void;
};

type Vote = {
	worker: string;
	ranking: string[];
	rationale: string;
	raw: string;
};

const STATIC_WORKER_MODELS: CouncilWorkerConfig[] = [
	{
		// OpenAI-backed worker. Pseudonym is intentionally provider-neutral.
		name: "brave-panda",
		provider: "openai-codex",
		model: "gpt-5.4",
		thinkingLevel: "medium",
	},
	{
		// Anthropic-backed worker. Pseudonym is intentionally provider-neutral.
		name: "clever-otter",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		thinkingLevel: "medium",
	},
	{
		// Google-backed worker. Pseudonym is intentionally provider-neutral.
		name: "steady-lynx",
		provider: "google",
		model: "gemini-3.5-flash",
		thinkingLevel: "medium",
	},
];

const DEFAULT_CONFIG: CouncilConfig = {
	workers: STATIC_WORKER_MODELS.length,
	planningRounds: 1,
	iterationRounds: 1,
	artifactRoot: ".pi/council-runs",
	readWrite: "ask",
	workerModels: STATIC_WORKER_MODELS,
};

export default function councilExtension(pi: ExtensionAPI) {
	pi.registerCommand("council", {
		description: "Run a multi-agent democratic implementation workflow",
		handler: async (args: string, ctx: any) => {
			await ctx.waitForIdle();

			const task = (args ?? "").trim() || (ctx.hasUI ? await ctx.ui.input("Council task:", "Describe the task") : "");
			if (!task) {
				ctx.ui.notify?.("Council cancelled: no task provided", "warning");
				return;
			}

			const config = await loadConfig(ctx.cwd);
			const runId = new Date().toISOString().replace(/[:.]/g, "-");
			const runDir = path.resolve(ctx.cwd, config.artifactRoot, runId);
			const workersDir = path.join(runDir, "workers");
			await mkdir(workersDir, { recursive: true });

			let readWrite = config.readWrite === "always";
			if (config.readWrite === "ask" && ctx.hasUI) {
				readWrite = await ctx.ui.confirm("Council mode", "Allow workers to modify isolated git worktrees?");
			}

			ctx.ui.notify?.(`Starting council run ${runId}`, "info");

			if (readWrite) {
				const ok = await prepareReadWriteRun(ctx);
				if (!ok) {
					ctx.ui.notify?.("Council cancelled: read-write setup was not approved", "warning");
					return;
				}
			}

			const coordinatorContext = serializeCurrentBranch(ctx);
			const workerSpecs = await createWorkerSpecs(ctx.cwd, runDir, workersDir, config.workerModels, readWrite);
			const workers = await createWorkers(workerSpecs, ctx, coordinatorContext);

			try {
				await writeFile(path.join(runDir, "run.json"), JSON.stringify({
					runId,
					task,
					readWrite,
					workers: workerSpecs.map((worker) => ({
						id: worker.id,
						name: worker.name,
						artifactPath: worker.artifactPath,
						worktreePath: worker.worktreePath,
					})),
					// Provider/model mapping is intentionally omitted until final reporting so workers
					// sharing the repository cannot trivially discover each other's backing models.
				}, null, 2));

				ctx.ui.setStatus?.("council", "Planning");
				const planningAnswers = await planningPhase(task, workers, ctx, config);
				await writeFile(path.join(runDir, "planning.md"), planningAnswers);

				ctx.ui.setStatus?.("council", "Execution");
				let artifacts = await executionPhase(task, planningAnswers, workers);
				await writeFile(path.join(runDir, "artifacts.json"), JSON.stringify(artifacts, null, 2));

				ctx.ui.setStatus?.("council", "Review");
				const feedbackByTarget = await reviewPhase(workers, artifacts, runDir);
				await writeFile(path.join(runDir, "feedback.json"), JSON.stringify(feedbackByTarget, null, 2));

				ctx.ui.setStatus?.("council", "Iteration");
				artifacts = await iterationPhase(workers, artifacts, feedbackByTarget, config.iterationRounds);
				await writeFile(path.join(runDir, "final-artifacts.json"), JSON.stringify(artifacts, null, 2));

				ctx.ui.setStatus?.("council", "Voting");
				const votes = await votingPhase(workers);
				const tally = tallyBorda(votes, workers.map((w) => w.spec.name));
				await writeFile(path.join(runDir, "votes.json"), JSON.stringify({ votes, tally }, null, 2));

				const winner = tally.winner;
				const report = await finalReport(task, runId, workers, artifacts, votes, tally, readWrite, runDir);
				await writeFile(path.join(runDir, "worker-models.json"), JSON.stringify(workerSpecs.map((worker) => ({
					name: worker.name,
					provider: worker.provider,
					model: worker.modelId,
					thinkingLevel: worker.thinkingLevel,
				})), null, 2));
				const reportPath = path.join(runDir, "final-report.md");
				await writeFile(reportPath, report);

				let adoptionNote = "";
				if (readWrite) {
					adoptionNote = await maybeAdoptWinner(ctx, workerSpecs.find((w) => w.name === winner), runDir);
				}

				pi.sendMessage({
					customType: "council-result",
					display: true,
					content: `${report}\n\n${adoptionNote}`,
					details: { runDir, reportPath, winner },
				}, { triggerTurn: false, deliverAs: "nextTurn" });

				ctx.ui.notify?.(`Council complete. Winner: ${winner}`, "info");
			} finally {
				ctx.ui.setStatus?.("council", undefined);
				for (const worker of workers) worker.dispose();
			}
		},
	});
}

async function loadConfig(cwd: string): Promise<CouncilConfig> {
	const globalConfig = await readJsonIfExists(globalCouncilConfigPath());
	const projectConfig = await readJsonIfExists(path.join(cwd, ".pi", "council.json"));
	const merged = { ...DEFAULT_CONFIG, ...globalConfig, ...projectConfig };
	const workerModels = merged.workerModels ?? DEFAULT_CONFIG.workerModels;
	return { ...merged, workers: workerModels.length, workerModels };
}

function globalCouncilConfigPath(): string {
	const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(process.env.HOME || "", ".pi", "agent");
	return path.join(agentDir, "council.json");
}

async function readJsonIfExists(filePath: string): Promise<any> {
	try {
		return JSON.parse(await readFile(filePath, "utf8"));
	} catch (error: any) {
		if (error?.code === "ENOENT") return {};
		throw new Error(`Failed to read Council config ${filePath}: ${error?.message ?? String(error)}`);
	}
}

function serializeCurrentBranch(ctx: any): string {
	try {
		const branch = ctx.sessionManager.getBranch?.() ?? ctx.sessionManager.getEntries?.() ?? [];
		return branch.map((entry: any) => JSON.stringify(entry)).join("\n");
	} catch (error) {
		return `Unable to serialize coordinator context: ${String(error)}`;
	}
}

async function prepareReadWriteRun(ctx: any): Promise<boolean> {
	try {
		await execFile("git", ["-C", ctx.cwd, "rev-parse", "--show-toplevel"]);
	} catch {
		ctx.ui.notify?.("Council read-write mode requires a git repository", "error");
		return false;
	}

	const { stdout } = await execFile("git", ["-C", ctx.cwd, "status", "--porcelain"]);
	if (stdout.trim() && ctx.hasUI) {
		return await ctx.ui.confirm("Dirty working tree", "The primary repository has uncommitted changes. Continue by creating worker worktrees from HEAD anyway?");
	}
	return !stdout.trim();
}

async function createWorkerSpecs(cwd: string, runDir: string, workersDir: string, workerModels: CouncilWorkerConfig[], readWrite: boolean): Promise<WorkerSpec[]> {
	const specs: WorkerSpec[] = [];
	for (let i = 0; i < workerModels.length; i++) {
		const workerModel = workerModels[i];
		const name = workerModel.name;
		const artifactDir = path.join(workersDir, name);
		await mkdir(path.join(artifactDir, "reviews"), { recursive: true });
		let workerCwd = cwd;
		let worktreePath: string | undefined;
		if (readWrite) {
			worktreePath = path.join(runDir, "worktrees", name);
			await mkdir(path.dirname(worktreePath), { recursive: true });
			await execFile("git", ["-C", cwd, "worktree", "add", worktreePath, "-b", `council/${path.basename(runDir)}/${name}`]);
			workerCwd = worktreePath;
			await writeFile(path.join(artifactDir, "worktree-path.txt"), worktreePath);
		}
		specs.push({
			id: `worker-${i + 1}`,
			name,
			provider: workerModel.provider,
			modelId: workerModel.model,
			thinkingLevel: workerModel.thinkingLevel,
			cwd: workerCwd,
			artifactDir,
			artifactPath: path.join(artifactDir, "artifact.md"),
			worktreePath,
		});
	}
	return specs;
}

async function createWorkers(specs: WorkerSpec[], ctx: any, coordinatorContext: string): Promise<WorkerHandle[]> {
	return Promise.all(specs.map(async (spec) => {
		const model = resolveWorkerModel(ctx, spec);
		ctx.ui.notify?.(`Council worker ${spec.name}: ${spec.provider}/${spec.modelId}`, "info");

		const { session } = await createAgentSession({
			cwd: spec.cwd,
			model,
			thinkingLevel: spec.thinkingLevel,
			modelRegistry: ctx.modelRegistry,
			sessionManager: SessionManager.inMemory(spec.cwd),
		});

		const bootstrap = workerBootstrapPrompt(spec, specs, coordinatorContext);
		await session.prompt(bootstrap);

		return {
			spec,
			prompt: async (text: string) => {
				await session.prompt(text);
				return lastAssistantText(session.messages as any[]);
			},
			dispose: () => session.dispose(),
		};
	}));
}

function resolveWorkerModel(ctx: any, spec: WorkerSpec): any {
	const model = ctx.modelRegistry?.find?.(spec.provider, spec.modelId) ?? getModel(spec.provider, spec.modelId);
	if (!model) {
		throw new Error(`Council worker ${spec.name} model not found: ${spec.provider}/${spec.modelId}`);
	}
	return model;
}

function workerBootstrapPrompt(spec: WorkerSpec, allSpecs: WorkerSpec[], coordinatorContext: string): string {
	const peers = allSpecs.filter((s) => s.name !== spec.name).map((s) => s.name).join(", ");
	return `You are Worker ${spec.name} in a Pi Council multi-agent workflow. Your peers are: ${peers}.

Your peers are AI agents, not humans. Treat peer feedback critically: adopt good ideas, reject weak ideas, and explain substantial pushback.

Persist your primary artifact at: ${spec.artifactPath}
${spec.worktreePath ? `You may modify files only in your isolated git worktree: ${spec.worktreePath}` : "This run is advisory/read-only unless later instructed otherwise."}

The Coordinator session context follows as JSONL entries. Use it as-is; do not ask for a summary by default.

<coordinator-context-jsonl>
${coordinatorContext}
</coordinator-context-jsonl>`;
}

async function planningPhase(task: string, workers: WorkerHandle[], ctx: any, config: CouncilConfig): Promise<string> {
	let answers = "";
	for (let round = 1; round <= config.planningRounds; round++) {
		const results = await Promise.all(workers.map((worker) => worker.prompt(`Planning round ${round}. Do not implement yet.

Task:
${task}

Existing user answers:
${answers || "(none)"}

Return clarifying questions if needed. If ready, say READY and list assumptions.`)));
		const questions = results.map((result, i) => `## ${workers[i].spec.name}\n\n${result}`).join("\n\n");
		await writeFile(path.join(path.dirname(workers[0].spec.artifactDir), "..", `planning-round-${round}.md`), questions);
		if (!ctx.hasUI) return `${answers}\n\n${questions}`;
		const userAnswer = await ctx.ui.input(`Council planning round ${round}`, `Answer or dismiss worker questions`);
		answers += `\n\n## User answers round ${round}\n${userAnswer || "Questions dismissed / proceed with assumptions."}`;
		if (!userAnswer) break;
	}
	return answers.trim() || "No user answers; proceed with stated assumptions.";
}

async function executionPhase(task: string, planningAnswers: string, workers: WorkerHandle[]) {
	const results = await Promise.all(workers.map(async (worker) => {
		const text = await worker.prompt(`Execution phase. Independently produce your candidate Artifact.

Task:
${task}

Planning answers:
${planningAnswers}

Write your primary Artifact to:
${worker.spec.artifactPath}

Include summary, approach, changed files if any, validation performed, and known risks.`);
		await ensureArtifact(worker.spec.artifactPath, text);
		return { worker: worker.spec.name, artifactPath: worker.spec.artifactPath, worktreePath: worker.spec.worktreePath, text: await readFile(worker.spec.artifactPath, "utf8") };
	}));
	return results;
}

async function reviewPhase(workers: WorkerHandle[], artifacts: any[], runDir: string) {
	const feedbackByTarget: Record<string, any[]> = {};
	for (const artifact of artifacts) feedbackByTarget[artifact.worker] = [];

	await Promise.all(workers.map(async (worker) => {
		const peers = artifacts.filter((artifact) => artifact.worker !== worker.spec.name);
		const prompt = `Review phase. Critically review each peer Artifact below. Do not revise your own Artifact yet.

Return feedback addressed to each peer. Every feedback item must have a stable ID with this format:
${worker.spec.name}-to-<target>-R<number>

Artifacts:
${peers.map((artifact) => `\n===== ${artifact.worker} =====\nPath: ${artifact.artifactPath}\n${artifact.text}`).join("\n")}`;
		const raw = await worker.prompt(prompt);
		await writeFile(path.join(worker.spec.artifactDir, "reviews", "peer-reviews.md"), raw);
		for (const peer of peers) {
			feedbackByTarget[peer.worker].push({ from: worker.spec.name, raw });
		}
	}));

	await writeFile(path.join(runDir, "feedback-by-target.json"), JSON.stringify(feedbackByTarget, null, 2));
	return feedbackByTarget;
}

async function iterationPhase(workers: WorkerHandle[], artifacts: any[], feedbackByTarget: Record<string, any[]>, maxRounds: number) {
	let currentArtifacts = artifacts;
	for (let round = 1; round <= maxRounds; round++) {
		currentArtifacts = await Promise.all(workers.map(async (worker) => {
			const feedback = feedbackByTarget[worker.spec.name] ?? [];
			const text = await worker.prompt(`Iteration round ${round}. You received attributed peer feedback below.

${feedback.map((item) => `From ${item.from}:\n${item.raw}`).join("\n\n") || "No feedback."}

Choose exactly one:
1. ITERATE: revise your Artifact at ${worker.spec.artifactPath} and include validation summary.
2. OPT_OUT: explain why no iteration is needed.

Reference feedback IDs exactly when responding.`);
			await ensureArtifact(worker.spec.artifactPath, text);
			return { worker: worker.spec.name, artifactPath: worker.spec.artifactPath, worktreePath: worker.spec.worktreePath, text: await readFile(worker.spec.artifactPath, "utf8"), iterationResponse: text };
		}));
	}
	return currentArtifacts;
}

async function votingPhase(workers: WorkerHandle[]): Promise<Vote[]> {
	return Promise.all(workers.map(async (worker) => {
		const raw = await worker.prompt(`Voting phase. Rank all candidates, including yourself, based only on the context you have accumulated during planning, execution, review, and iteration.

Consider final Artifact quality and process quality: validation, peer feedback given, responsiveness to feedback received, and quality of pushback.

Return an ordered preference list of worker names plus a brief rationale.`);
		return { worker: worker.spec.name, ranking: parseRanking(raw, workers.map((w) => w.spec.name)), rationale: raw, raw };
	}));
}

function tallyBorda(votes: Vote[], candidates: string[]) {
	const scores: Record<string, number> = Object.fromEntries(candidates.map((candidate) => [candidate, 0]));
	const firstPlaces: Record<string, number> = Object.fromEntries(candidates.map((candidate) => [candidate, 0]));
	const nonSelfScores: Record<string, number> = Object.fromEntries(candidates.map((candidate) => [candidate, 0]));
	const n = candidates.length;

	const validVotes = votes.filter((vote) => vote.ranking.length > 0);
	for (const vote of validVotes) {
		const ranking = completeRanking(vote.ranking, candidates);
		ranking.forEach((candidate, index) => {
			const points = n - index - 1;
			scores[candidate] += points;
			if (vote.worker !== candidate) nonSelfScores[candidate] += points;
			if (index === 0) firstPlaces[candidate] += 1;
		});
	}

	const winner = [...candidates].sort((a, b) =>
		(scores[b] - scores[a]) ||
		(firstPlaces[b] - firstPlaces[a]) ||
		(nonSelfScores[b] - nonSelfScores[a]) ||
		a.localeCompare(b)
	)[0];

	return { winner, scores, firstPlaces, nonSelfScores, validVoteCount: validVotes.length, invalidVotes: votes.filter((vote) => vote.ranking.length === 0).map((vote) => vote.worker) };
}

async function finalReport(task: string, runId: string, workers: WorkerHandle[], artifacts: any[], votes: Vote[], tally: any, readWrite: boolean, runDir: string) {
	const winnerArtifact = artifacts.find((artifact) => artifact.worker === tally.winner);
	let diffSummary = "Not a read-write run.";
	if (readWrite && winnerArtifact?.worktreePath) {
		try {
			await execFile("git", ["-C", winnerArtifact.worktreePath, "add", "-N", "."]);
			const { stdout } = await execFile("git", ["-C", winnerArtifact.worktreePath, "diff", "--stat"]);
			diffSummary = stdout || "No diff.";
		} catch (error) {
			diffSummary = `Unable to compute diff: ${String(error)}`;
		}
	}

	return `# Council result

Run: ${runId}
Run directory: ${runDir}

## Task

${task}

## Workers

${workers.map((worker) => `- ${worker.spec.name}: ${worker.spec.provider}/${worker.spec.modelId}${worker.spec.worktreePath ? ` (${worker.spec.worktreePath})` : ""}`).join("\n")}

## Winner

${tally.winner}

## Votes

${votes.map((vote) => `- ${vote.worker}: ${vote.ranking.length ? `[${vote.ranking.join(", ")}]` : "INVALID/EMPTY VOTE"}`).join("\n")}

## Borda totals

${Object.entries(tally.scores).map(([name, score]) => `- ${name}: ${score}`).join("\n")}

Valid votes: ${tally.validVoteCount}
Invalid/empty votes: ${tally.invalidVotes.length ? tally.invalidVotes.join(", ") : "none"}

## Winning Artifact

Path: ${winnerArtifact?.artifactPath ?? "unknown"}

${winnerArtifact?.text ?? ""}

## Repository changes

\`\`\`text
${diffSummary}
\`\`\`
`;
}

async function maybeAdoptWinner(ctx: any, winner: WorkerSpec | undefined, runDir: string): Promise<string> {
	if (!winner?.worktreePath) return "No winning worktree to adopt.";
	const patchPath = path.join(runDir, "winner.patch");
	await execFile("git", ["-C", winner.worktreePath, "add", "-N", "."]);
	const { stdout } = await execFile("git", ["-C", winner.worktreePath, "diff", "--binary"]);
	await writeFile(patchPath, stdout);
	if (!stdout.trim()) return "Winning worktree has no diff to apply.";

	const approve = ctx.hasUI ? await ctx.ui.confirm("Adopt winning changes?", `Apply ${winner.name}'s patch to the primary working tree? Patch: ${patchPath}`) : false;
	if (!approve) return `Winning patch saved but not applied: ${patchPath}`;

	await execFile("git", ["-C", ctx.cwd, "apply", patchPath]);
	return `Applied winning patch from ${winner.name}. Patch saved at: ${patchPath}`;
}

async function ensureArtifact(artifactPath: string, fallback: string) {
	try {
		const existing = await readFile(artifactPath, "utf8");
		if (existing.trim()) return;
	} catch {
		// Missing artifact; write fallback below.
	}
	await writeFile(artifactPath, fallback || "WORKER_ERROR: Worker produced no artifact or assistant text.");
}

function lastAssistantText(messages: any[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message?.role === "assistant") {
			const text = contentToText(message.content);
			if (text) return text;
			if (message.errorMessage) return `WORKER_ERROR: ${message.errorMessage}`;
			return "";
		}
	}
	return "";
}

function contentToText(content: any): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((part) => part?.type === "text" ? part.text : "").filter(Boolean).join("\n");
}

function parseRanking(raw: string, candidates: string[]): string[] {
	const bracketMatch = raw.match(/\[[^\]]+\]/);
	if (bracketMatch) {
		try {
			const parsed = JSON.parse(bracketMatch[0].replace(/'/g, '"'));
			if (Array.isArray(parsed)) return parsed.filter((name) => candidates.includes(name));
		} catch {
			// Fall through.
		}
	}
	return candidates
		.map((candidate) => ({ candidate, index: raw.indexOf(candidate) }))
		.filter((item) => item.index >= 0)
		.sort((a, b) => a.index - b.index)
		.map((item) => item.candidate);
}

function completeRanking(ranking: string[], candidates: string[]): string[] {
	const seen = new Set<string>();
	const complete: string[] = [];
	for (const name of ranking) {
		if (candidates.includes(name) && !seen.has(name)) {
			seen.add(name);
			complete.push(name);
		}
	}
	for (const candidate of candidates) {
		if (!seen.has(candidate)) complete.push(candidate);
	}
	return complete;
}
