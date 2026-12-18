import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, QueryFailedError } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import { runWithTenant } from '@/infra/persistence/typeorm/tenant-context.storage';
import type { ForeignCustomer } from '../domain/foreign-customer';
import {
  CustomerAlreadyExistsError,
  CustomerDirectory,
  type CustomerKey,
  type CustomerListFilter,
  type CustomerListResult,
  type CustomerNfeData,
  type CustomerScope,
  type SavedCustomer,
} from '../domain/customer-directory';
import { CompanyCustomerOrmEntity } from './company-customer.orm-entity';
import { CustomerOrmEntity } from './customer.orm-entity';

function toIndIeDest(value: number | null): 1 | 2 | 9 | null {
  return value === 1 || value === 2 || value === 9 ? value : null;
}

function toForeign(row: CustomerOrmEntity): ForeignCustomer | null {
  if (!row.foreignCountry || !row.foreignAddress) return null;
  return {
    ...(row.foreignTaxId ? { taxId: row.foreignTaxId } : {}),
    ...(row.foreignNoTaxIdReason
      ? { noTaxIdReason: row.foreignNoTaxIdReason as 'exempt' | 'not_required' }
      : {}),
    country: row.foreignCountry,
    ...row.foreignAddress,
  };
}

const keyOf = (key: CustomerKey | string): CustomerKey =>
  typeof key === 'string' ? { taxId: key } : key;

function toCustomer(
  row: CustomerOrmEntity,
  companyIds: string[] = [],
): SavedCustomer {
  return {
    id: row.id,
    taxId: row.taxId,
    foreign: toForeign(row),
    name: row.name,
    email: row.email,
    address: row.address ?? null,
    indIeDest: toIndIeDest(row.indIeDest),
    stateRegistration: row.stateRegistration ?? null,
    companyIds,
    lastUsedAt: row.lastUsedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** `%` and `_` typed by the user are searched literally. */
const escapeLike = (text: string) => text.replace(/[\\%_]/g, '\\$&');

function tablePath(metadata: { tablePath: string }): string {
  return metadata.tablePath
    .split('.')
    .map((part) => `"${part}"`)
    .join('.');
}

@Injectable()
export class TypeOrmCustomerDirectory extends CustomerDirectory {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {
    super();
  }

  private customers() {
    return this.dataSource.getRepository(CustomerOrmEntity);
  }

  private links() {
    return this.dataSource.getRepository(CompanyCustomerOrmEntity);
  }

  private async companyIdsOf(
    scope: CustomerScope,
    customerIds: string[],
  ): Promise<Map<string, string[]>> {
    const result = new Map<string, string[]>();
    if (customerIds.length === 0) return result;
    const rows = await this.links()
      .createQueryBuilder('cc')
      .select(['cc.customerId AS "customerId"', 'cc.companyId AS "companyId"'])
      .where('cc.tenantId = :tenantId AND cc.environment = :environment', {
        tenantId: scope.tenantId,
        environment: scope.environment,
      })
      .andWhere('cc.customerId IN (:...customerIds)', { customerIds })
      .orderBy('cc.lastUsedAt', 'DESC')
      .addOrderBy('cc.createdAt', 'DESC')
      .getRawMany<{ customerId: string; companyId: string }>();
    for (const row of rows) {
      const ids = result.get(row.customerId);
      if (ids) ids.push(row.companyId);
      else result.set(row.customerId, [row.companyId]);
    }
    return result;
  }

  async find(
    scope: CustomerScope,
    key: CustomerKey | string,
  ): Promise<SavedCustomer | null> {
    return runWithTenant(scope.tenantId, async () => {
      const row = await this.customers().findOne({
        where: { ...scope, ...keyOf(key) },
      });
      if (!row) return null;
      const ids = await this.companyIdsOf(scope, [row.id]);
      return toCustomer(row, ids.get(row.id) ?? []);
    });
  }

  async remember(
    scope: CustomerScope,
    customer: {
      taxId: string;
      name: string;
      email?: string | null;
      companyId?: string;
    } & CustomerNfeData,
  ): Promise<void> {
    const repository = this.customers();
    const table = tablePath(repository.metadata);
    const linkTable = tablePath(this.links().metadata);
    const linked = customer.companyId
      ? `, linked AS (
          INSERT INTO ${linkTable} AS cc (tenant_id, environment, company_id, customer_id)
          SELECT $1, $2, $9, saved.id FROM saved WHERE true
          ON CONFLICT (company_id, customer_id) DO UPDATE SET
            last_used_at = now(),
            updated_at = now()
          RETURNING customer_id
        )`
      : '';
    const params: unknown[] = [
      scope.tenantId,
      scope.environment,
      customer.taxId,
      customer.name,
      customer.email ?? null,
      customer.address ? JSON.stringify(customer.address) : null,
      customer.indIeDest ?? null,
      customer.stateRegistration?.trim() || null,
    ];
    if (customer.companyId) params.push(customer.companyId);
    await runWithTenant(scope.tenantId, () =>
      repository.query(
        `WITH saved AS (
           INSERT INTO ${table} AS saved (tenant_id, environment, tax_id, name, email, address, ind_ie_dest, state_registration)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)
           ON CONFLICT (tenant_id, environment, tax_id) DO UPDATE SET
             name = COALESCE(NULLIF(btrim(saved.name), ''), EXCLUDED.name),
             email = COALESCE(NULLIF(btrim(saved.email), ''), NULLIF(btrim(EXCLUDED.email), '')),
             address = COALESCE(saved.address, EXCLUDED.address),
             ind_ie_dest = COALESCE(saved.ind_ie_dest, EXCLUDED.ind_ie_dest),
             state_registration = COALESCE(NULLIF(btrim(saved.state_registration), ''), EXCLUDED.state_registration),
             last_used_at = now(),
             updated_at = now()
           RETURNING id
         )${linked}
         SELECT id FROM saved`,
        params,
      ),
    );
  }

  async rememberForeign(
    scope: CustomerScope,
    customer: {
      name: string;
      email?: string | null;
      foreign: ForeignCustomer;
      companyId?: string;
    },
  ): Promise<void> {
    const repository = this.customers();
    const table = tablePath(repository.metadata);
    const linkTable = tablePath(this.links().metadata);
    const { taxId, noTaxIdReason, country, ...address } = customer.foreign;
    // With a NIF the customer is the (country, NIF) pair; without one, the (country, name) pair.
    const conflict = taxId
      ? `(tenant_id, environment, foreign_country, foreign_tax_id) WHERE foreign_tax_id IS NOT NULL`
      : `(tenant_id, environment, foreign_country, (lower(btrim(name)))) WHERE tax_id IS NULL AND foreign_tax_id IS NULL`;
    const linked = customer.companyId
      ? `, linked AS (
          INSERT INTO ${linkTable} AS cc (tenant_id, environment, company_id, customer_id)
          SELECT $1, $2, $9, saved.id FROM saved WHERE true
          ON CONFLICT (company_id, customer_id) DO UPDATE SET
            last_used_at = now(),
            updated_at = now()
          RETURNING customer_id
        )`
      : '';
    const params: unknown[] = [
      scope.tenantId,
      scope.environment,
      customer.name,
      customer.email ?? null,
      country,
      taxId ?? null,
      taxId ? null : (noTaxIdReason ?? null),
      JSON.stringify(address),
    ];
    if (customer.companyId) params.push(customer.companyId);
    await runWithTenant(scope.tenantId, () =>
      repository.query(
        `WITH saved AS (
           INSERT INTO ${table} AS saved (tenant_id, environment, name, email, foreign_country, foreign_tax_id, foreign_no_tax_id_reason, foreign_address)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
           ON CONFLICT ${conflict} DO UPDATE SET
             name = COALESCE(NULLIF(btrim(saved.name), ''), EXCLUDED.name),
             email = COALESCE(NULLIF(btrim(saved.email), ''), NULLIF(btrim(EXCLUDED.email), '')),
             last_used_at = now(),
             updated_at = now()
           RETURNING id
         )${linked}
         SELECT id FROM saved`,
        params,
      ),
    );
  }

  async list(
    scope: CustomerScope,
    filter: CustomerListFilter,
    page: { limit: number; offset: number },
  ): Promise<CustomerListResult> {
    return runWithTenant(scope.tenantId, async () => {
      const query = this.customers()
        .createQueryBuilder('c')
        .where(
          'c.tenantId = :tenantId AND c.environment = :environment',
          scope,
        );
      if (filter.companyId) {
        query.innerJoin(
          CompanyCustomerOrmEntity,
          'cc',
          'cc.customerId = c.id AND cc.tenantId = c.tenantId AND cc.environment = c.environment AND cc.companyId = :companyId',
          { companyId: filter.companyId },
        );
      }
      const search = filter.search?.trim();
      if (search) {
        const digits = search.replace(/[^0-9A-Za-z]/g, '').toUpperCase();
        query.andWhere(
          digits
            ? `(c.name ILIKE :name ESCAPE '\\' OR c.taxId LIKE :taxId ESCAPE '\\' OR UPPER(c.foreignTaxId) LIKE :taxId ESCAPE '\\')`
            : `c.name ILIKE :name ESCAPE '\\'`,
          {
            name: `%${escapeLike(search)}%`,
            taxId: `${escapeLike(digits)}%`,
          },
        );
      }
      const [rows, total] = await query
        .orderBy(filter.companyId ? 'cc.lastUsedAt' : 'c.lastUsedAt', 'DESC')
        .addOrderBy('c.taxId', 'ASC')
        .addOrderBy('c.name', 'ASC')
        .offset(page.offset)
        .limit(page.limit)
        .getManyAndCount();
      const ids = await this.companyIdsOf(
        scope,
        rows.map((row) => row.id),
      );
      return {
        items: rows.map((row) => toCustomer(row, ids.get(row.id) ?? [])),
        total,
      };
    });
  }

  async link(
    scope: CustomerScope,
    key: CustomerKey | string,
    companyId: string,
  ): Promise<SavedCustomer | null> {
    return runWithTenant(scope.tenantId, async () => {
      const row = await this.customers().findOne({
        where: { ...scope, ...keyOf(key) },
      });
      if (!row) return null;
      const linkTable = tablePath(this.links().metadata);
      await this.links().query(
        `INSERT INTO ${linkTable} AS cc (tenant_id, environment, company_id, customer_id)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (company_id, customer_id) DO UPDATE SET
           last_used_at = now(),
           updated_at = now()`,
        [scope.tenantId, scope.environment, companyId, row.id],
      );
      const ids = await this.companyIdsOf(scope, [row.id]);
      return toCustomer(row, ids.get(row.id) ?? []);
    });
  }

  async unlink(
    scope: CustomerScope,
    key: CustomerKey | string,
    companyId: string,
  ): Promise<SavedCustomer | null> {
    return runWithTenant(scope.tenantId, async () => {
      const row = await this.customers().findOne({
        where: { ...scope, ...keyOf(key) },
      });
      if (!row) return null;
      await this.links().delete({
        tenantId: scope.tenantId,
        environment: scope.environment,
        companyId,
        customerId: row.id,
      });
      const ids = await this.companyIdsOf(scope, [row.id]);
      return toCustomer(row, ids.get(row.id) ?? []);
    });
  }

  async update(
    scope: CustomerScope,
    key: CustomerKey | string,
    change: { name?: string; email?: string | null } & CustomerNfeData,
  ): Promise<SavedCustomer | null> {
    return runWithTenant(scope.tenantId, async () => {
      const customers = this.customers();
      const where = { ...scope, ...keyOf(key) };
      const row = await customers.findOne({ where });
      if (!row) return null;
      const patch: QueryDeepPartialEntity<CustomerOrmEntity> = {
        updatedAt: new Date(),
      };
      if (change.name !== undefined) patch.name = change.name;
      if (change.email !== undefined) patch.email = change.email;
      if (change.address !== undefined) patch.address = change.address;
      if (change.indIeDest !== undefined) patch.indIeDest = change.indIeDest;
      if (change.stateRegistration !== undefined)
        patch.stateRegistration = change.stateRegistration;
      try {
        await customers.update(where, patch);
      } catch (error) {
        if (
          error instanceof QueryFailedError &&
          (error.driverError as { code?: string } | undefined)?.code === '23505'
        )
          throw new CustomerAlreadyExistsError();
        throw error;
      }
      const updated = await customers.findOneByOrFail(where);
      const ids = await this.companyIdsOf(scope, [updated.id]);
      return toCustomer(updated, ids.get(updated.id) ?? []);
    });
  }

  async remove(
    scope: CustomerScope,
    key: CustomerKey | string,
  ): Promise<boolean> {
    const result = await runWithTenant(scope.tenantId, () =>
      this.customers().delete({ ...scope, ...keyOf(key) }),
    );
    return (result.affected ?? 0) > 0;
  }
}
