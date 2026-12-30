import {
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuthUserService } from '@/modules/auth/application/auth-user.service';
import { PasswordlessWorkspaceService } from '@/modules/auth/application/passwordless-workspace.service';
import {
  PanelOfficesRepository,
  type PanelOfficeSummary,
} from './panel-offices.repository';
import { panelMonth, panelQuota } from './panel-quota';
import { PanelQuotaService } from './panel-quota.service';

const refuse = (code: string, message: string) =>
  new UnprocessableEntityException({ code, message });

/** What the panel may do: create, limit and pause workspaces. It never reads notes, companies or files. */
@Injectable()
export class PanelOfficesService {
  constructor(
    private readonly offices: PanelOfficesRepository,
    private readonly quota: PanelQuotaService,
    private readonly users: AuthUserService,
    private readonly workspaces: PasswordlessWorkspaceService,
    private readonly config: ConfigService,
  ) {}

  async list() {
    const month = panelMonth();
    return (await this.offices.list(month)).map((row) =>
      this.present(row, month),
    );
  }

  private present(row: PanelOfficeSummary, month: string) {
    const { office } = row;
    return {
      id: row.id,
      /** Only what the panel or the customer named: null for a person's own unused workspace. */
      name: office?.name ?? null,
      ownerName: row.ownerName,
      ownerEmail: row.ownerEmail,
      reference: office?.reference ?? null,
      active: office?.active ?? true,
      exempt: office?.exempt ?? false,
      /** Nobody manages it: it was here before the panel and has no limit. */
      unmanaged: !office,
      ...panelQuota(office, month),
      planName: office?.planName ?? null,
      planNotes: office?.planNotes ?? null,
      includedNotes: office?.includedNotes ?? null,
      extraNotes: office?.extraMonth === month ? office.extraNotes : 0,
      authorized: row.authorized,
      pending: row.pending,
      members: row.members,
      companies: row.companies,
      createdAt: row.createdAt.toISOString(),
    };
  }

  private loginUrl(): string {
    return new URL(
      '/login',
      this.config.get<string>('APP_URL') ?? 'http://localhost:3000/app',
    ).toString();
  }

  /** The person signs in with the code sent to this e-mail: no password or link leaves here. */
  private async openWorkspace(email: string, personName?: string) {
    const user = await this.users.createUser({ email, name: personName });
    const existed = await this.offices.tenantExists(user.id);
    if (!existed) await this.workspaces.ensureWorkspace(user);
    // Someone who was already here before the panel keeps no limit.
    await this.offices.start(user.id, {
      exempt: existed || this.quota.isPlatformAdmin(user.email),
    });
    return { id: user.id, email: user.email, existed };
  }

  async create(input: { name: string; email: string }) {
    const known = await this.users.findByEmail(input.email);
    if (known && (await this.offices.tenantExists(known.id)))
      throw refuse(
        'PANEL_OFFICE_EXISTS',
        'Esta pessoa já tem uma conta no Notas. Procure por ela na lista.',
      );
    const { id, email } = await this.openWorkspace(input.email);
    await this.offices.update(id, { name: input.name.trim() });
    return { id, email, url: this.loginUrl() };
  }

  /** Starts managing a workspace that was here before, without taking anything from it. */
  private async managed(id: string): Promise<void> {
    if (!(await this.offices.tenantExists(id)))
      throw new NotFoundException({
        code: 'RESOURCE_NOT_FOUND',
        message: 'Workspace not found',
      });
    await this.offices.start(id, { exempt: true });
  }

  async update(
    id: string,
    patch: { active?: boolean; exempt?: boolean; extraNotes?: number },
  ): Promise<void> {
    await this.managed(id);
    await this.offices.update(id, {
      active: patch.active,
      exempt: patch.exempt,
      ...(patch.extraNotes === undefined
        ? {}
        : { extraNotes: patch.extraNotes, extraMonth: panelMonth() }),
    });
  }

  async setPlan(
    id: string,
    plan: { name: string; notes: number } | null,
  ): Promise<void> {
    await this.managed(id);
    await this.offices.update(id, {
      planName: plan?.name ?? null,
      planNotes: plan?.notes ?? null,
    });
  }

  setWorkspaces(workspaces: Array<{ reference: string; notes: number }>) {
    return this.offices.setIncluded(workspaces);
  }

  /** First access of a customer whose plan elsewhere includes notes. Links the two, once. */
  async access(
    reference: string,
    input: {
      officeName: string;
      email: string;
      personName: string;
      notes: number;
    },
  ) {
    const linked = await this.offices.findAsPanel('reference', reference);
    const person = await this.users.findByEmail(input.email);
    if (linked) {
      if (linked.tenantId !== person?.id) {
        const owner = await this.users.findById(linked.tenantId);
        throw refuse(
          'PANEL_ASK_INVITATION',
          `O Notas do escritório já foi aberto por ${owner?.email ?? 'outra pessoa'}. Peça um convite a essa pessoa.`,
        );
      }
      await this.offices.update(linked.tenantId, {
        includedNotes: input.notes,
      });
      return { url: this.loginUrl(), email: person.email };
    }
    const own = person
      ? await this.offices.findAsPanel('tenant_id', person.id)
      : null;
    if (own?.reference)
      throw refuse(
        'PANEL_ALREADY_LINKED',
        'O Notas desta pessoa já está ligado a outro escritório. Entre com outro e-mail.',
      );
    const { id, email } = await this.openWorkspace(
      input.email,
      input.personName.trim(),
    );
    await this.offices.update(id, {
      reference,
      includedNotes: input.notes,
      ...(own?.name ? {} : { name: input.officeName.trim() }),
    });
    return { url: this.loginUrl(), email };
  }
}
