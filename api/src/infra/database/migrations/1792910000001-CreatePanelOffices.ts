import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * What an external panel decided about a workspace: its monthly notes, and whether it is paused.
 * No row means nobody manages the workspace, so it has no limit (every ordinary self-hosted
 * install). The workspace itself can only read its row: only the panel routes write.
 *
 * The timestamp sits right after the self-hosted plan on purpose: later upstream migrations and
 * their "undo the last N" tests are not disturbed. TypeORM runs it by name on existing databases.
 */
export class CreatePanelOffices1792910000001 implements MigrationInterface {
  private schema(runner: QueryRunner): string {
    const options = runner.connection.options;
    return runner.connection.driver.escape(
      'schema' in options ? (options.schema ?? 'corvo') : 'corvo',
    );
  }

  async up(runner: QueryRunner): Promise<void> {
    const s = this.schema(runner);
    await runner.query(`CREATE TABLE ${s}.panel_offices (
      tenant_id uuid PRIMARY KEY REFERENCES ${s}.tenants(id) ON DELETE CASCADE,
      name varchar(200),
      reference uuid UNIQUE,
      active boolean NOT NULL DEFAULT true,
      exempt boolean NOT NULL DEFAULT false,
      plan_name varchar(100),
      plan_notes integer CHECK (plan_notes >= 0),
      included_notes integer CHECK (included_notes >= 0),
      extra_notes integer NOT NULL DEFAULT 0 CHECK (extra_notes >= 0),
      extra_month char(7),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )`);
    const system = "current_setting('app.system_context', true) = 'on'";
    const owner =
      "tenant_id::text = current_setting('app.current_tenant_id', true)";
    await runner.query(
      `ALTER TABLE ${s}.panel_offices ENABLE ROW LEVEL SECURITY`,
    );
    await runner.query(
      `ALTER TABLE ${s}.panel_offices FORCE ROW LEVEL SECURITY`,
    );
    await runner.query(
      `CREATE POLICY tenant_isolation_policy ON ${s}.panel_offices FOR SELECT USING (${owner} OR ${system})`,
    );
    await runner.query(
      `CREATE POLICY panel_write_policy ON ${s}.panel_offices USING (${system}) WITH CHECK (${system})`,
    );
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(`DROP TABLE ${this.schema(runner)}.panel_offices`);
  }
}
