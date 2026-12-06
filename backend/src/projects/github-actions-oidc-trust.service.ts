import { Injectable, Logger, ServiceUnavailableException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { GetRoleCommand, IAMClient, UpdateAssumeRolePolicyCommand } from "@aws-sdk/client-iam";

export type TrustStatement = {
  Effect?: string;
  Action?: string | string[];
  Principal?: { Federated?: string | string[] };
  Condition?: Record<string, Record<string, string | string[]>>;
};

export type TrustPolicy = { Version?: string; Statement?: TrustStatement | TrustStatement[] };

export const OIDC_AUTHORIZATION_STAGE = "oidc_authorization";
// AWS rejected DeployGuard's own credentials/role, as opposed to a transient or unrelated IAM failure.
const AWS_AUTHORIZATION_ERROR_CODES = new Set(["InvalidClientTokenId", "UnrecognizedClientException", "ExpiredToken", "ExpiredTokenException", "SignatureDoesNotMatch", "AccessDenied", "AccessDeniedException", "AuthFailure", "InvalidIdentityToken"]);

/** Platform AWS access failed before dispatch. Carries only the AWS error name, never its message. */
export class GithubActionsAwsAccessError extends ServiceUnavailableException {
  constructor(readonly awsErrorCode: string) {
    super(`DeployGuard could not authorize this repository with AWS (IAM ${AWS_AUTHORIZATION_ERROR_CODES.has(awsErrorCode) ? `rejected the platform AWS credentials or role access: ${awsErrorCode}` : `error: ${awsErrorCode}`}). This is a platform configuration defect; no application credential or project setting is required.`);
  }
  get authorizationRejected() { return AWS_AUTHORIZATION_ERROR_CODES.has(this.awsErrorCode); }
}

const redact = (text: string) => text.replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "[REDACTED_AWS_KEY_ID]").replace(/(secret|token|signature)[=:]\s*\S+/gi, "$1=[REDACTED]").slice(0, 500);
const values = (value: string | string[] | undefined) => Array.isArray(value) ? value : value ? [value] : [];
const githubOidcStatement = (policy: TrustPolicy) => {
  const statements = Array.isArray(policy.Statement) ? policy.Statement : policy.Statement ? [policy.Statement] : [];
  const statement = statements.find((candidate) => {
    const actions = values(candidate.Action);
    const principals = values(candidate.Principal?.Federated);
    return candidate.Effect === "Allow"
      && actions.includes("sts:AssumeRoleWithWebIdentity")
      && principals.some((principal) => principal.endsWith("oidc-provider/token.actions.githubusercontent.com"))
      && values(candidate.Condition?.StringEquals?.["token.actions.githubusercontent.com:aud"]).includes("sts.amazonaws.com");
  });
  if (!statement) throw new Error("GitHub OIDC trust statement is missing");
  return statement;
};
const subjects = (statement: TrustStatement) => ["StringLike", "StringEquals"].flatMap((operator) =>
  values(statement.Condition?.[operator]?.["token.actions.githubusercontent.com:sub"]));
const matches = (pattern: string, subject: string) => {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(subject);
};

export function authorizeGithubRepositoryInTrust(policy: TrustPolicy, trustSubjects: string[]) {
  const statement = githubOidcStatement(policy);
  const missing = [...new Set(trustSubjects)].filter((trustSubject) => !subjects(statement).includes(trustSubject));
  if (!missing.length) return false;
  statement.Condition ||= {};
  statement.Condition.StringLike ||= {};
  const equals = statement.Condition.StringEquals || {};
  const existing = values(statement.Condition.StringLike["token.actions.githubusercontent.com:sub"])
    .concat(values(equals["token.actions.githubusercontent.com:sub"]));
  statement.Condition.StringLike["token.actions.githubusercontent.com:sub"] = [...new Set([...existing, ...missing])];
  if (equals["token.actions.githubusercontent.com:sub"] !== undefined) delete equals["token.actions.githubusercontent.com:sub"];
  return true;
}

export function githubTrustAuthorizesRepository(policy: TrustPolicy, repositoryFullName: string) {
  return githubTrustAuthorizesSubject(policy, `repo:${repositoryFullName}:*`);
}

export function githubTrustAuthorizesSubject(policy: TrustPolicy, trustSubject: string) {
  return subjects(githubOidcStatement(policy)).some((candidate) => matches(candidate, trustSubject));
}

export function githubTrustIncludesSubject(policy: TrustPolicy, trustSubject: string) {
  return subjects(githubOidcStatement(policy)).includes(trustSubject);
}

export function githubTrustUpdateRequired(policy: TrustPolicy, trustSubjects: string[], platformManaged: boolean) {
  if (trustSubjects.every((trustSubject) => githubTrustIncludesSubject(policy, trustSubject))) return false;
  if (!platformManaged) throw new Error("GitHub Actions IAM trust is externally managed");
  return true;
}

@Injectable()
export class GithubActionsOidcTrustService {
  private readonly logger = new Logger(GithubActionsOidcTrustService.name);
  private readonly inFlight = new Map<string, Promise<void>>();

  constructor(private readonly config: ConfigService) {}

  async ensureRepositoryAuthorized(repositoryFullName: string, trustSubjects: string[]) {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repositoryFullName)) {
      throw this.platformConfigurationError();
    }
    const active = this.inFlight.get(repositoryFullName);
    if (active) return active;
    const uniqueSubjects = [...new Set(trustSubjects)];
    const [owner, repository] = repositoryFullName.split("/");
    const legacy = `repo:${owner}/${repository}:*`.toLowerCase();
    const valid = uniqueSubjects.length === 2 && uniqueSubjects.every((subject) => {
      if (!/^repo:[A-Za-z0-9_.-]+(?:@\d+)?\/[A-Za-z0-9_.-]+(?:@\d+)?:\*$/.test(subject)) return false;
      return subject.replace(/@\d+/g, "").toLowerCase() === legacy;
    }) && uniqueSubjects.some((subject) => /@\d+\//.test(subject) && /@\d+:\*$/.test(subject))
      && uniqueSubjects.some((subject) => !/@\d+/.test(subject));
    if (!valid) throw this.platformConfigurationError();
    const task = this.ensure(uniqueSubjects);
    this.inFlight.set(repositoryFullName, task);
    try { await task; } finally {
      if (this.inFlight.get(repositoryFullName) === task) this.inFlight.delete(repositoryFullName);
    }
  }

  private async ensure(trustSubjects: string[]) {
    const roleArn = this.config.get<string>("DEPLOYGUARD_GITHUB_ACTIONS_ROLE_ARN", "").trim();
    const roleName = roleArn.split("/").pop();
    if (!/^arn:aws:iam::\d{12}:role\/.+/.test(roleArn) || !roleName) throw this.platformConfigurationError();
    const client = new IAMClient({ region: this.config.get<string>("AWS_REGION", "us-east-1") });
    try {
      const role = (await client.send(new GetRoleCommand({ RoleName: roleName }))).Role;
      const policy = this.policy(role?.AssumeRolePolicyDocument);
      const platformManaged = this.config.get<string>("DEPLOYGUARD_GITHUB_ACTIONS_ROLE_MANAGEMENT", "external") === "platform";
      if (!githubTrustUpdateRequired(policy, trustSubjects, platformManaged)) return;
      if (!authorizeGithubRepositoryInTrust(policy, trustSubjects)) return;
      await client.send(new UpdateAssumeRolePolicyCommand({
        RoleName: roleName,
        PolicyDocument: JSON.stringify(policy),
      }));

      const verified = this.policy((await client.send(new GetRoleCommand({ RoleName: roleName }))).Role?.AssumeRolePolicyDocument);
      if (!trustSubjects.every((trustSubject) => githubTrustIncludesSubject(verified, trustSubject))) throw new Error("OIDC trust verification failed");
    } catch (error) {
      this.logger.error(redact(`GitHub OIDC trust authorization failed for role ${roleName}: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`));
      // Only SDK service errors (they carry $metadata) have a trustworthy, bounded error name.
      const code = error instanceof Error && "$metadata" in error && /^[A-Za-z0-9]{1,64}$/.test(error.name) ? error.name : null;
      throw code ? new GithubActionsAwsAccessError(code) : this.platformConfigurationError();
    } finally {
      client.destroy();
    }
  }

  private policy(value: string | undefined): TrustPolicy {
    if (!value) throw new Error("OIDC trust policy is missing");
    try { return JSON.parse(value); } catch {
      return JSON.parse(decodeURIComponent(value.replace(/\+/g, "%20")));
    }
  }

  private platformConfigurationError() {
    return new ServiceUnavailableException("DeployGuard could not authorize this repository with AWS. This is a platform configuration defect; no application credential or project setting is required.");
  }
}
