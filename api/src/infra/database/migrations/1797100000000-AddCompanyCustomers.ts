import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Links a saved customer to a company. The customer stays one shared row per workspace,
 * environment and document; each company sees and reuses only the customers linked to it.
 * The link is created when an invoice of the company uses the customer and can also be
 * created or removed explicitly.
 */
export class AddCompanyCustomers1797100000000 implements MigrationInterface {
  private schema(runner: QueryRunner): string {
    const options = runner.connection.options;
    return runner.connection.driver.escape(
      'schema' in options ? (options.schema ?? 'corvo') : 'corvo',
    );
  }

  async up(runner: QueryRunner): Promise<void> {
    const s = this.schema(runner);
    await runner.query(
      `CREATE UNIQUE INDEX uq_customers_id_scope ON ${s}.customers (id, tenant_id, environment)`,
    );
    await runner.query(`CREATE TABLE ${s}.company_customers (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id uuid NOT NULL REFERENCES ${s}.tenants(id) ON DELETE CASCADE,
      environment varchar(10) NOT NULL,
      company_id uuid NOT NULL,
      customer_id uuid NOT NULL,
      last_used_at timestamptz NOT NULL DEFAULT now(),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT fk_company_customers_company FOREIGN KEY (company_id, tenant_id, environment) REFERENCES ${s}.nfse_companies(id, tenant_id, environment) ON DELETE CASCADE,
      CONSTRAINT fk_company_customers_customer FOREIGN KEY (customer_id, tenant_id, environment) REFERENCES ${s}.customers(id, tenant_id, environment) ON DELETE CASCADE,
      CONSTRAINT ck_company_customers_environment CHECK (environment IN ('test','live'))
    )`);
    await runner.query(
      `CREATE UNIQUE INDEX uq_company_customers_company_customer ON ${s}.company_customers (company_id, customer_id)`,
    );
    await runner.query(
      `CREATE INDEX idx_company_customers_customer ON ${s}.company_customers (customer_id)`,
    );
    await runner.query(
      `CREATE INDEX idx_company_customers_recent ON ${s}.company_customers (tenant_id, environment, company_id, last_used_at DESC)`,
    );

    const system = "current_setting('app.system_context', true) = 'on'";
    const owner =
      "tenant_id::text = current_setting('app.current_tenant_id', true)";
    await runner.query(
      `ALTER TABLE ${s}.company_customers ENABLE ROW LEVEL SECURITY`,
    );
    await runner.query(
      `ALTER TABLE ${s}.company_customers FORCE ROW LEVEL SECURITY`,
    );
    await runner.query(
      `CREATE POLICY tenant_isolation_policy ON ${s}.company_customers USING (${owner} OR ${system}) WITH CHECK (${owner} OR ${system})`,
    );
  }

  async down(runner: QueryRunner): Promise<void> {
    const s = this.schema(runner);
    await runner.query(`DROP TABLE ${s}.company_customers`);
    await runner.query(`DROP INDEX IF EXISTS ${s}.uq_customers_id_scope`);
  }
}
