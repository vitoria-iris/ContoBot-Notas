import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Marks the cancellation requests the hourly check may pick up by itself. The rows that already
 * exist stay null on purpose: nothing is filled in.
 */
export class AddCancellationTrackedAt1797200000000 implements MigrationInterface {
  private schema(runner: QueryRunner): string {
    const options = runner.connection.options;
    return runner.connection.driver.escape(
      'schema' in options ? (options.schema ?? 'corvo') : 'corvo',
    );
  }

  async up(runner: QueryRunner): Promise<void> {
    await runner.query(
      `ALTER TABLE ${this.schema(runner)}.nfse_invoices
         ADD COLUMN cancellation_tracked_at timestamptz`,
    );
  }

  async down(runner: QueryRunner): Promise<void> {
    await runner.query(
      `ALTER TABLE ${this.schema(runner)}.nfse_invoices
         DROP COLUMN cancellation_tracked_at`,
    );
  }
}
