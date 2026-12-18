import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { createTypeOrmOptions } from '../typeorm.options';
import { AddCompanyCustomers1797100000000 } from './1797100000000-AddCompanyCustomers';

const url = process.env.MIGRATION_TEST_DATABASE_URL;
if (
  url &&
  (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname) ||
    !new URL(url).pathname.endsWith('_test'))
)
  throw new Error('Migration tests require a local _test database');
const describePostgres = url ? describe : describe.skip;
const schema = `company_cust_${randomUUID().replaceAll('-', '')}`;

describePostgres('company customers migration', () => {
  let db: DataSource;
  const migration = new AddCompanyCustomers1797100000000();
  const tenant = randomUUID();
  const company = randomUUID();
  const customer = randomUUID();

  const run = async (direction: 'up' | 'down') => {
    const runner = db.createQueryRunner();
    try {
      await migration[direction](runner);
    } finally {
      await runner.release();
    }
  };

  beforeAll(async () => {
    if (!url) throw new Error('Test database URL is required');
    db = new DataSource(
      createTypeOrmOptions({ url, schema, ssl: false, logging: false }),
    );
    await db.initialize();
    await db.query(`CREATE SCHEMA "${schema}"`);
    await db.runMigrations();
    await db.query(`INSERT INTO "${schema}".tenants (id) VALUES ($1)`, [
      tenant,
    ]);
    await db.query(
      `INSERT INTO "${schema}".nfse_companies
         (id, tenant_id, legal_name, tax_id, tax_regime, environment)
       VALUES ($1, $2, 'Empresa', '11111111000111', 'simples', 'live')`,
      [company, tenant],
    );
    await db.query(
      `INSERT INTO "${schema}".customers (id, tenant_id, environment, tax_id, name)
       VALUES ($1, $2, 'live', '11222333000181', 'Acme')`,
      [customer, tenant],
    );
  }, 120000);

  afterAll(async () => {
    if (db?.isInitialized) {
      await db.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await db.destroy();
    }
  });

  it('creates the link table with RLS and cascades from both the company and the customer', async () => {
    const rows: Array<{
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }> = await db.query(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class
         WHERE relnamespace = $1::regnamespace AND relname = 'company_customers'`,
      [schema],
    );
    expect(rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
    await db.query(
      `INSERT INTO "${schema}".company_customers (tenant_id, environment, company_id, customer_id)
       VALUES ($1, 'live', $2, $3)`,
      [tenant, company, customer],
    );
    await expect(
      db.query(
        `INSERT INTO "${schema}".company_customers (tenant_id, environment, company_id, customer_id)
         VALUES ($1, 'live', $2, $3)`,
        [tenant, company, customer],
      ),
    ).rejects.toMatchObject({ code: '23505' });
    await db.query(`DELETE FROM "${schema}".customers WHERE id = $1`, [
      customer,
    ]);
    const links: unknown[] = await db.query(
      `SELECT 1 FROM "${schema}".company_customers`,
    );
    expect(links).toHaveLength(0);
  });

  it('down removes the table and scope index, and up brings them back', async () => {
    await run('down');
    const gone: unknown[] = await db.query(
      `SELECT 1 FROM information_schema.tables
       WHERE table_schema = $1 AND table_name = 'company_customers'`,
      [schema],
    );
    expect(gone).toHaveLength(0);
    const indexGone: unknown[] = await db.query(
      `SELECT 1 FROM pg_indexes
       WHERE schemaname = $1 AND indexname = 'uq_customers_id_scope'`,
      [schema],
    );
    expect(indexGone).toHaveLength(0);
    await run('up');
    const back: unknown[] = await db.query(
      `SELECT 1 FROM information_schema.tables
       WHERE table_schema = $1 AND table_name = 'company_customers'`,
      [schema],
    );
    expect(back).toHaveLength(1);
  });
});
