// packages/pi-context/index.ts — the single manifest entry for pi-context.
// One jiti module loads every minimal-stack component through this file; each
// factory is a named export of its component.
// The kernel entries stay OUT: @pi-context/kernel is its own package (§2.2) —
// until the carve-out lands, the repo-root dev shim lists them directly.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { caseInsensitiveRead } from "./components/case-insensitive-read.js";
import { changeContext } from "./components/change-context.js";
import { chunkReader } from "./components/chunk-reader.js";
import { clearCommand } from "./components/clear-command.js";
import { contextBudget } from "./components/context-budget/index.js";
import { growthAnalyze } from "./components/growth-analyze.js";
import { learningLoop } from "./components/learning-loop.js";
import { payloadRecorder } from "./components/payload-recorder.js";
import { progressBuffer } from "./components/progress-buffer.js";
import { projectMapper } from "./components/project-mapper.js";
import { projectSkills } from "./components/project-skills.js";
import { sessionSummariser } from "./components/session-summariser.js";
import { stateGates } from "./components/state-gates.js";
import { tokPerSec } from "./components/tok-per-sec.js";
import { toolResultFormatters } from "./components/tool-result-formatters.js";
import { webFetch } from "./components/web-fetch.js";
import { webSearch } from "./components/web-search.js";

export default function piContext(pi: ExtensionAPI): void {
	// contextBudget types its param as a local structural interface (PiExtensionApi),
	// so the loop casts once instead of every factory conforming to one signature.
	for (const ext of [
		caseInsensitiveRead, changeContext, chunkReader, clearCommand, contextBudget,
		growthAnalyze, learningLoop, payloadRecorder, progressBuffer, projectMapper, projectSkills, sessionSummariser,
		tokPerSec, toolResultFormatters, webFetch, webSearch, stateGates,
	] as Array<(api: ExtensionAPI) => void>) {
		ext(pi);
	}
}
