import "reflect-metadata";
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DataSource } from "typeorm";
import { canonicalEnvironmentName } from "../src/projects/canonical-environment";
import { NotificationSubscription } from "../src/notifications/notification-subscription.entity";
import { ProjectDeletionService } from "../src/projects/project-deletion.service";
import { PipelineRunStatus, ProjectPipelineRun } from "../src/projects/project-pipeline-run.entity";
import { Project } from "../src/projects/project.entity";

// Real Postgres: the retain_audit_evidence trigger is what broke destroy cleanup, so a mock cannot prove this.
// Everything runs in one transaction that is always rolled back; immutable audit rows never persist.
const dataSource = new DataSource({
  type: "postgres",
  host: process.env.DATABASE_HOST || "localhost",
  port: Number(process.env.DATABASE_PORT || "5433"),
  username: process.env.DATABASE_USERNAME || "mini_paas_user",
  password: process.env.DATABASE_PASSWORD || "mini_paas_password",
  database: process.env.DATABASE_NAME || "mini_paas",
  synchronize: false,
  entities: [join(__dirname, "../src/**/*.entity.ts")],
});

void (async () => {
  await dataSource.initialize();
  const runner = dataSource.createQueryRunner();
  await runner.startTransaction();
  try {
    const manager = runner.manager;
    const [{ trigger }] = await manager.query(`SELECT count(*)::int AS trigger FROM pg_trigger WHERE tgname = 'retain_audit_evidence' AND tgrelid = 'audit_logs'::regclass`);
    assert.equal(trigger, 1, "fixture database must carry the immutable audit trigger");
    const [{ id: userId }] = await manager.query(`SELECT id FROM users ORDER BY id LIMIT 1`);
    const project = await manager.getRepository(Project).save(manager.getRepository(Project).create({
      ownerUserId: userId, name: "audit-retention-fixture", repositoryUrl: "https://github.com/owner/audit-retention-fixture", repositoryFullName: `owner/audit-retention-${randomUUID()}`,
    }));
    const environmentName = canonicalEnvironmentName(project);
    const generationId = randomUUID();
    await manager.query(`INSERT INTO project_deployment_generations (id, project_id, environment_name, ordinal, terraform_state_key) VALUES ($1, $2, $3, 1, 'fixture')`, [generationId, project.id, environmentName]);
    const destroy = await manager.getRepository(ProjectPipelineRun).save(manager.getRepository(ProjectPipelineRun).create({
      projectId: project.id, triggeredByUserId: userId, repositoryUrl: project.repositoryUrl, targetBranch: "main", generationId,
      status: PipelineRunStatus.COMPLETED, currentStage: "project_delete_cleanup",
      metadata: { deploymentAction: "destroy" },
    }));
    destroy.metadata = {
      deploymentAction: "destroy",
      destroyVerification: {
        contractVersion: "deployguard.destroy-result/v2", deploymentOperationId: destroy.id, projectId: project.id, environmentName, generationIds: [generationId],
        status: "project_delete_ready", generationResourcesRemoved: true, projectResourcesRemoved: true, terraformStateArtifactsRemoved: true, sharedPlatformUntouched: true,
      },
    };
    await manager.query(`INSERT INTO project_environment_routes (project_id, environment_name, listener_priority, live_generation_id) VALUES ($1, $2, 19999, $3)`, [project.id, environmentName, generationId]);
    await manager.query(`INSERT INTO audit_logs (action, resource_type, resource_id, status, metadata) VALUES ('project.destroy', 'project', $1, 'success', $2)`, [project.id, { projectId: project.id }]);

    const service = new ProjectDeletionService(
      { transaction: (work: (m: typeof manager) => unknown) => work(manager) } as unknown as DataSource,
      manager.getRepository(Project),
      manager.getRepository(NotificationSubscription),
      { removeManagedWorkflow: async () => undefined } as any,
      { deleteProjectResources: async () => undefined } as any,
    );
    assert.deepEqual(await service.finalize(project, destroy), { projectId: project.id, status: "deleted" }, "destroy cleanup completes under the immutable audit trigger");

    const count = async (sql: string) => (await manager.query(sql, [project.id]))[0].count as number;
    assert.equal(await count(`SELECT count(*)::int FROM projects WHERE id = $1`), 0, "project record is removed");
    assert.equal(await count(`SELECT count(*)::int FROM project_environment_routes WHERE project_id = $1`), 0, "route record is removed, so no stale live route survives");
    assert.equal(await count(`SELECT count(*)::int FROM project_pipeline_runs WHERE project_id = $1`), 0, "operation records cascade with the project");
    assert.equal(await count(`SELECT count(*)::int FROM audit_logs WHERE resource_id = $1 OR metadata->>'projectId' = $1`), 1, "audit evidence outlives the project");
    console.log("PROJECT_DELETION_AUDIT_RETENTION=PASS REAL_POSTGRES_TRIGGER=1 ROUTE_REMOVED=1 AUDIT_RETAINED=1");
  } finally {
    await runner.rollbackTransaction();
    await runner.release();
    await dataSource.destroy();
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
