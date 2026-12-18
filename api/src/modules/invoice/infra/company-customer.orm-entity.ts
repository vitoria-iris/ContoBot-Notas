import { Check, Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

@Entity('company_customers')
@Check('ck_company_customers_environment', `environment IN ('test','live')`)
@Index('uq_company_customers_company_customer', ['companyId', 'customerId'], {
  unique: true,
})
export class CompanyCustomerOrmEntity {
  @PrimaryGeneratedColumn('uuid') declare id: string;
  @Column({ name: 'tenant_id', type: 'uuid' }) declare tenantId: string;
  @Column({ type: 'varchar', length: 10 }) declare environment: string;
  @Column({ name: 'company_id', type: 'uuid' }) declare companyId: string;
  @Column({ name: 'customer_id', type: 'uuid' }) declare customerId: string;
  @Column({ name: 'last_used_at', type: 'timestamptz', default: () => 'now()' })
  declare lastUsedAt: Date;
  @Column({ name: 'created_at', type: 'timestamptz', default: () => 'now()' })
  declare createdAt: Date;
  @Column({ name: 'updated_at', type: 'timestamptz', default: () => 'now()' })
  declare updatedAt: Date;
}
