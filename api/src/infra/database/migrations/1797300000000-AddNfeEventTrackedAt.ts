import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Marks the NF-e events that keep being looked at until the SEFAZ answers. The rows that already
 * exist stay null on purpose: nothing is filled in.
 */
export class AddNfeEventTrackedAt1797300000000 implements MigrationInterface {
  private schema(runner: QueryRunner): string {
    const options = runner.connection.options;
    return runner.connection.driver.escape(
      'schema' in options ? (options.schema ?? 'corvo') : 'corvo',
    );
  }

  async up(runner: QueryRunner): Promise<void> {
    await runner.query(
      `ALTER TABLE ${this.schema(runner)}.nfe_document_events
         ADD COLUMN tracked_at timestamptz`,
    );
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(
      `ALTER TABLE ${this.schema(runner)}.nfe_document_events
         DROP COLUMN tracked_at`,
    );
  }
}
