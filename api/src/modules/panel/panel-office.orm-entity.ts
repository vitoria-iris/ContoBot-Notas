import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  ForeignKey,
  PrimaryColumn,
  Unique,
  UpdateDateColumn,
} from 'typeorm';

/**
 * Describes `panel_offices` so the schema checks know the table. Reads and writes go through
 * `PanelOfficesRepository`, in SQL.
 */
@Entity('panel_offices')
@ForeignKey('TenantOrmEntity', ['tenantId'], ['id'], {
  name: 'panel_offices_tenant_id_fkey',
  onDelete: 'CASCADE',
})
@Unique('panel_offices_reference_key', ['reference'])
@Check('panel_offices_plan_notes_check', 'plan_notes >= 0')
@Check('panel_offices_included_notes_check', 'included_notes >= 0')
@Check('panel_offices_extra_notes_check', 'extra_notes >= 0')
export class PanelOfficeOrmEntity {
  @PrimaryColumn({
    name: 'tenant_id',
    type: 'uuid',
    primaryKeyConstraintName: 'panel_offices_pkey',
  })
  tenantId!: string;
  @Column({ type: 'varchar', length: 200, nullable: true })
  name!: string | null;
  @Column({ type: 'uuid', nullable: true }) reference!: string | null;
  @Column({ type: 'boolean', default: true }) active!: boolean;
  @Column({ type: 'boolean', default: false }) exempt!: boolean;
  @Column({ name: 'plan_name', type: 'varchar', length: 100, nullable: true })
  planName!: string | null;
  @Column({ name: 'plan_notes', type: 'integer', nullable: true })
  planNotes!: number | null;
  @Column({ name: 'included_notes', type: 'integer', nullable: true })
  includedNotes!: number | null;
  @Column({ name: 'extra_notes', type: 'integer', default: 0 })
  extraNotes!: number;
  @Column({ name: 'extra_month', type: 'char', length: 7, nullable: true })
  extraMonth!: string | null;
  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt!: Date;
  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt!: Date;
}
