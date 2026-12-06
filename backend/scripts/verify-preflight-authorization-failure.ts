import { strict as assert } from "node:assert";
import { Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { IAMClient } from "@aws-sdk/client-iam";
import { GithubActionsAwsAccessError, GithubActionsOidcTrustService } from "../src/projects/github-actions-oidc-trust.service";
import { RailpackDeploymentService } from "../src/projects/railpack-deployment.service";
import { ProjectCurrentStateService } from "../src/projects/current-state/project-current-state.service";
import { deployguardOperationStagePresentation, githubActionsFailureLifecyclePhase } from "../src/projects/pipeline/github-actions-stage-presentation";
import { PipelineRunStatus } from "../src/projects/project-pipeline-run.entity";

const subjects = ["repo:example@1/application@2:*", "repo:example/application:*"];
// AWS's documented example key: matches the redaction pattern, and secret scanners recognise it as a placeholder.
const secretKeyId = "AKIAIOSFODNN7EXAMPLE";

async function oidcFailure(error: Error) {
  const logged: string[] = [];
  const originalSend = IAMClient.prototype.send;
  const originalDestroy = IAMClient.prototype.destroy;
  const originalLog = Logger.prototype.error;
  (IAMClient.prototype as any).send = async () => { throw error; };
  (IAMClient.prototype as any).destroy = () => undefined;
  (Logger.prototype as any).error = (message: string) => { logged.push(String(message)); };
  try {
    const service = new GithubActionsOidcTrustService(new ConfigService({ DEPLOYGUARD_GITHUB_ACTIONS_ROLE_ARN: "arn:aws:iam::111111111111:role/deployguard", AWS_REGION: "us-east-1" }));
    const thrown = await service.ensureRepositoryAuthorized("example/application", subjects).then(() => null, (caught) => caught);
    return { thrown, logged };
  } finally {
    (IAMClient.prototype as any).send = originalSend;
    (IAMClient.prototype as any).destroy = originalDestroy;
    (Logger.prototype as any).error = originalLog;
  }
}

async function verifyOidcDiagnostics() {
  const sdkError = Object.assign(new Error(`The security token included in the request is invalid. key ${secretKeyId}`), { name: "InvalidClientTokenId", $metadata: { httpStatusCode: 403 } });
  const { thrown, logged } = await oidcFailure(sdkError);
  assert.ok(thrown instanceof GithubActionsAwsAccessError, "an AWS SDK failure surfaces its AWS error code");
  assert.equal(thrown.awsErrorCode, "InvalidClientTokenId");
  assert.equal(thrown.authorizationRejected, true);
  assert.match(thrown.message, /could not authorize this repository with AWS/);
  assert.match(thrown.message, /InvalidClientTokenId/);
  assert.doesNotMatch(thrown.message, new RegExp(secretKeyId), "the user-facing error never carries the AWS message");
  assert.equal(logged.length, 1, "the underlying AWS error is logged exactly once");
  assert.match(logged[0], /InvalidClientTokenId/, "the log keeps the AWS error name for operators");
  assert.doesNotMatch(logged[0], new RegExp(secretKeyId), "the log redacts AWS access key ids");

  const throttled = await oidcFailure(Object.assign(new Error("slow down"), { name: "Throttling", $metadata: {} }));
  assert.equal((throttled.thrown as GithubActionsAwsAccessError).authorizationRejected, false, "a non-authorization IAM error is not reported as rejected credentials");

  const local = await oidcFailure(new Error("OIDC trust verification failed"));
  assert.ok(!(local.thrown instanceof GithubActionsAwsAccessError), "a non-AWS failure keeps the generic platform message");
  assert.match(local.thrown.message, /could not authorize this repository/);
  assert.equal(local.logged.length, 1, "non-AWS failures are logged too");

  const failure = (RailpackDeploymentService.prototype as any).dispatchFailure.call({}, thrown, "oidc_authorization");
  assert.equal(failure.stage, "oidc_authorization");
  assert.equal(failure.ownership.failureOwner, "EXTERNAL_PROVIDER");
  assert.equal(failure.ownership.externalProvider, "aws");
  assert.equal(failure.ownership.failureCode, "DG_AWS_AUTHORIZATION_FAILED");
  assert.equal(failure.evidence.awsErrorCode, "InvalidClientTokenId");
  const transient = (RailpackDeploymentService.prototype as any).dispatchFailure.call({}, throttled.thrown, "oidc_authorization");
  assert.equal(transient.ownership.failureCode, "DG_AWS_PROVIDER_FAILED");
}

function verifyStagePresentation() {
  assert.equal(deployguardOperationStagePresentation("oidc_authorization").label, "Authorize AWS Access");
  assert.equal(deployguardOperationStagePresentation("aws_capability_verification").label, "Verify AWS Capabilities");
  for (const stage of ["oidc_authorization", "aws_capability_verification", "runtime_configuration"]) {
    assert.equal(githubActionsFailureLifecyclePhase(stage), "source", `${stage} is a pre-dispatch phase, not a runtime deployment failure`);
  }
}

const base = (extra: Record<string, unknown> = {}) => ({
  repository: "example/application", branch: "main", commit: null, latestAttempt: null,
  stableRelease: null, stableUrl: null, estimatedCost: null, missingConfiguration: [], advisories: [], applicationError: null,
  canRetry: false, stateAuthority: null,
  developerState: "ready", developerAction: "deploy", developerMessage: "ready", progress: { percentage: 0, phase: null, label: "Ready" },
  ...extra,
});

async function verifyDispatchProjection() {
  const createdAt = new Date("2026-12-03T07:00:08.233Z");
  const failedAt = new Date("2026-12-03T07:00:25.462Z");
  const failed: any = {
    id: "8f52ec6d-2e36-4535-9559-69e827543e89", projectId: "11111111-1111-4111-8111-111111111111", generationId: null,
    status: PipelineRunStatus.FAILED, currentStage: "oidc_authorization", githubWorkflowRunId: null, commitSha: "a".repeat(40),
    createdAt, startedAt: createdAt, completedAt: null, failedAt, updatedAt: failedAt,
    errorMessage: "DeployGuard could not authorize this repository with AWS (IAM rejected the platform AWS credentials or role access: InvalidClientTokenId).",
    failureOwner: "EXTERNAL_PROVIDER", externalProvider: "aws", failureCode: "DG_AWS_AUTHORIZATION_FAILED",
    metadata: { executionEngine: "railpack", deploymentAction: "deploy", attempt: 1, dispatchState: "failed", failedStage: "oidc_authorization" },
  };
  const builder: any = { where() { return this; }, andWhere() { return this; }, orderBy() { return this; }, clone() { return this; }, getOne: async () => failed };
  const service = Object.create(ProjectCurrentStateService.prototype) as any;
  service.runRepository = { createQueryBuilder: () => builder };
  service.releaseRepository = { findOne: async () => null };
  const state = await service.withGithubActionsState(failed.projectId, "dev", base(), null);
  assert.equal(state.latestAttempt.dispatchFailure, true, "the attempt is explicitly marked as failed before dispatch");
  assert.equal(state.latestAttempt.workflowRunId, null);
  assert.equal(state.latestAttempt.failedStage, "oidc_authorization");
  assert.equal(state.latestAttempt.failedStageLabel, "Authorize AWS Access");
  assert.equal(state.latestAttempt.completedAt, failedAt.toISOString(), "duration ends at the preflight failure, not at a deployment completion");
  assert.match(state.developerMessage, /Authorize AWS Access/);
  assert.match(state.developerMessage, /before GitHub Actions dispatch; no workflow run was created/);
  assert.match(state.developerMessage, /InvalidClientTokenId/, "the actionable AWS error code reaches the status message");
  assert.doesNotMatch(state.developerMessage, /previous release/i, "without a prior release nothing claims one may be available");
  assert.equal(state.progress.label, "Failed before dispatch");
}

function verifyRuntimeFreshness() {
  const service = Object.create(ProjectCurrentStateService.prototype) as any;
  service.config = new ConfigService({});
  const failedToday = new Date().toISOString();
  const promotedAt = "2026-10-26T04:17:28.000Z";
  const projected = base({
    developerState: "failed_application",
    stableUrl: "https://app.example.test",
    stableRelease: { id: "r1", operationId: "o1", revision: "1", generationId: "g1", commit: "a".repeat(40), promotedAt, rollbackAvailable: false, runtimeIdentity: null },
    latestAttempt: { operationId: "o2", operationType: "deploy", status: "failed_application", outcome: "blocked", occurredAt: failedToday, dispatchFailure: true },
    progress: { percentage: 0, phase: "source", label: "Failed before dispatch" },
    applicationError: { category: "configuration", message: "x" },
  });
  const unprobed = service.withStateAuthority("p", "dev", projected, null, null);
  assert.equal(unprobed.stateAuthority.state, "LIVE", "the previous release remains the canonical release state");
  assert.equal(unprobed.stateAuthority.applicationHealth.status, "unavailable", "historical release health is not current health");
  assert.equal(unprobed.stateAuthority.runtime.source, "verified_release");
  assert.equal(unprobed.stateAuthority.runtime.observedAt, promotedAt);
  assert.equal(unprobed.stateAuthority.reconciliation.lastReconciledAt, promotedAt, "a newer failed attempt does not refresh runtime evidence");
  assert.equal(unprobed.stateAuthority.reconciliation.freshness, "stale", "an October release is stale next to a December failed attempt");
  assert.equal(unprobed.infrastructureEvidence.freshness, "stale");

  const unknown = service.withStateAuthority("p", "dev", projected, null, { observedAt: failedToday, runtime: "unknown", resources: { ecs: "unknown", alb: "unknown", cloudWatch: "unknown" }, evidence: null }).stateAuthority;
  assert.equal(unknown.runtime.state, "unknown", "a failed AWS probe is reported as unknown, never present");
  assert.equal(unknown.applicationHealth.status, "unavailable");
  assert.equal(unknown.reconciliation.freshness, "stale", "an unsuccessful probe does not make the evidence current");

  const evidence = { observedAt: failedToday, ecr: { repository: "r", imageTag: null, imageDigest: null }, ecs: { cluster: "c", service: "s", taskDefinitionRevision: 1, desiredCount: 1, runningCount: 1, pendingCount: 0 }, alb: { name: "a", status: "active", targetHealth: ["healthy"], endpoint: null }, services: [] };
  const present = service.withStateAuthority("p", "dev", projected, evidence, { observedAt: failedToday, runtime: "present", resources: { ecs: "present", alb: "present", cloudWatch: "present" }, evidence }).stateAuthority;
  assert.equal(present.runtime.state, "present");
  assert.equal(present.applicationHealth.status, "healthy", "only a successful fresh AWS observation is current health");
  assert.equal(present.reconciliation.freshness, "current");
}

(async () => {
  await verifyOidcDiagnostics();
  verifyStagePresentation();
  await verifyDispatchProjection();
  verifyRuntimeFreshness();
  console.log("PREFLIGHT_AUTHORIZATION_FAILURE=PASS");
})().catch((error) => { console.error(error); process.exit(1); });
