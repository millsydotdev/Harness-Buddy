import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
const log = readFileSync(process.argv[2], "utf8").trim().split(/\r?\n/);
const receipt = JSON.parse(log.at(-1));
const { buildId } = JSON.parse(readFileSync("dist/build-info.json", "utf8"));
assert.equal(receipt.buildId, buildId);
assert.ok(buildId.startsWith(process.env.GITHUB_SHA.slice(0, 12) + "-"));
assert.equal(receipt.consumerDependencyGraph.actual, receipt.consumerDependencyGraph.expected);
assert.ok(receipt.consumerDependencyGraph.actual > 0);
assert.ok(receipt.bundledFiles > receipt.consumerDependencyGraph.actual);
assert.ok(receipt.packIntegrity);
assert.match(receipt.packSha256, /^[a-f0-9]{64}$/);
assert.equal(createHash("sha256").update(readFileSync(process.env.HB_VERIFIED_PACKAGE_PATH)).digest("hex"), receipt.packSha256);
for (const name of ["packedSkill","liveRuntimeAndAdminInstructions","packedCodexGuidance","projectRegistration","unrelatedProjectBytesPreserved","idempotentProjectPreview","explicitAuthorizedDelegation","noAutonomousDispatch","minimalCategoryNoRawPrompt"]) {
  assert.equal(receipt.workerGuidance?.[name], true, "Missing packed worker guidance proof: " + name);
}
assert.equal(receipt.referenceRuntime, process.version);
assert.equal(receipt.environment, process.platform + "-" + process.arch);
if (process.platform === "win32") {
  assert.deepEqual(receipt.windowsNativeLaunchers, { commandPrompt: true, powershell: true });
}
const bound = { commit: process.env.GITHUB_SHA, runId: process.env.GITHUB_RUN_ID, runAttempt: process.env.GITHUB_RUN_ATTEMPT, receipt };
writeFileSync(process.argv[3], JSON.stringify(bound, null, 2) + "\n", { flag: "wx", mode: 0o600 });
console.log(JSON.stringify(bound));
