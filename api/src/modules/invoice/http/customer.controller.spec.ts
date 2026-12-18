import { NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CustomerController } from './customer.controller';
import { UpdateCustomerDto } from './customer.dto';

const TENANT = '01927de2-1234-7890-abcd-ef0123456789';
const request = (apiKeyEnvironment: 'test' | 'live' = 'live') =>
  ({ authContext: { activeTenantId: TENANT, apiKeyEnvironment } }) as never;
const saved = {
  id: '0192aaaa-0000-7000-8000-000000000001',
  taxId: '11222333000181',
  name: 'Acme Ltda',
  email: null,
  companyIds: [],
  lastUsedAt: new Date('2026-11-10T12:00:00Z'),
  createdAt: new Date('2026-11-01T12:00:00Z'),
  updatedAt: new Date('2026-11-10T12:00:00Z'),
};

describe('CustomerController', () => {
  const directory = {
    list: jest.fn(),
    find: jest.fn(),
    update: jest.fn(),
    remove: jest.fn(),
    link: jest.fn(),
    unlink: jest.fn(),
  };
  const registry = { lookup: jest.fn() };
  const companies = { findById: jest.fn() };
  const controller = new CustomerController(
    directory as never,
    registry,
    companies as never,
  );
  beforeEach(() => {
    jest.clearAllMocks();
    companies.findById.mockResolvedValue({ id: 'company' });
  });

  it('lists in the workspace and environment of the caller, with a cursor to the next page', async () => {
    directory.list.mockResolvedValue({ items: [saved], total: 3 });
    const page = await controller.list(
      { limit: 1, search: 'acme' },
      request('test'),
    );
    expect(directory.list).toHaveBeenCalledWith(
      { tenantId: TENANT, environment: 'test' },
      { search: 'acme', companyId: undefined },
      { limit: 1, offset: 0 },
    );
    expect(page.data).toEqual([
      expect.objectContaining({
        taxId: '11222333000181',
        name: 'Acme Ltda',
        companyIds: [],
        lastUsedAt: '2026-11-10T12:00:00.000Z',
      }),
    ]);
    expect(page.pagination).toMatchObject({ hasMore: true, nextCursor: '1' });
  });

  it('lists only the customers linked to a company after checking it belongs to the caller', async () => {
    const companyId = '0192aaaa-0000-7000-8000-000000000010';
    directory.list.mockResolvedValue({ items: [], total: 0 });
    await controller.list({ limit: 20, companyId }, request('test'));
    expect(companies.findById).toHaveBeenCalledWith(companyId, TENANT, 'test');
    expect(directory.list).toHaveBeenCalledWith(
      { tenantId: TENANT, environment: 'test' },
      { search: undefined, companyId },
      { limit: 20, offset: 0 },
    );
  });

  it('links and unlinks a customer to a company, checking the company first', async () => {
    const companyId = '0192aaaa-0000-7000-8000-000000000010';
    const linked = { ...saved, companyIds: [companyId] };
    directory.link.mockResolvedValue(linked);
    const result = await controller.link(
      '11.222.333/0001-81',
      companyId,
      request(),
    );
    expect(companies.findById).toHaveBeenCalledWith(companyId, TENANT, 'live');
    expect(directory.link).toHaveBeenCalledWith(
      { tenantId: TENANT, environment: 'live' },
      { taxId: '11222333000181' },
      companyId,
    );
    expect(result.data.companyIds).toEqual([companyId]);
    directory.unlink.mockResolvedValue(saved);
    const removed = await controller.unlink(
      '11222333000181',
      companyId,
      request(),
    );
    expect(directory.unlink).toHaveBeenCalledWith(
      { tenantId: TENANT, environment: 'live' },
      { taxId: '11222333000181' },
      companyId,
    );
    expect(removed.data.companyIds).toEqual([]);
  });

  it('answers 404 when linking or unlinking an unknown customer', async () => {
    const companyId = '0192aaaa-0000-7000-8000-000000000010';
    directory.link.mockResolvedValue(null);
    directory.unlink.mockResolvedValue(null);
    await expect(
      controller.link('11222333000181', companyId, request()),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      controller.unlink('11222333000181', companyId, request()),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('looks up a valid CNPJ in the public registry', async () => {
    const info = { name: 'Acme Ltda', city: 'São Paulo', state: 'SP' };
    registry.lookup.mockResolvedValue(info);
    await expect(
      controller.registryLookup('11.222.333/0001-81'),
    ).resolves.toEqual({ data: info });
    expect(registry.lookup).toHaveBeenCalledWith('11222333000181');
  });

  it('answers null data when the registry fails and never looks up a CPF or a bad document', async () => {
    registry.lookup.mockResolvedValue(null);
    await expect(controller.registryLookup('11222333000181')).resolves.toEqual({
      data: null,
    });
    await expect(controller.registryLookup('52998224725')).resolves.toEqual({
      data: null,
    });
    await expect(controller.registryLookup('123')).resolves.toEqual({
      data: null,
    });
    expect(registry.lookup).toHaveBeenCalledTimes(1);
  });

  it('finds a customer by a document with punctuation', async () => {
    directory.find.mockResolvedValue(saved);
    const result = await controller.get('11.222.333/0001-81', request());
    expect(directory.find).toHaveBeenCalledWith(
      { tenantId: TENANT, environment: 'live' },
      { taxId: '11222333000181' },
    );
    expect(result.data.name).toBe('Acme Ltda');
  });

  it('finds, updates and removes a customer abroad by its id', async () => {
    const id = '0192aaaa-0000-7000-8000-000000000002';
    const abroad = {
      ...saved,
      id,
      taxId: null,
      foreign: {
        taxId: '123456789',
        country: 'US',
        postalCode: '10001',
        city: 'New York',
        region: 'NY',
        street: 'Main St',
        number: '1',
        district: 'Midtown',
      },
    };
    const scope = { tenantId: TENANT, environment: 'live' };
    directory.find.mockResolvedValue(abroad);
    const result = await controller.get(id, request());
    expect(directory.find).toHaveBeenCalledWith(scope, { id });
    expect(result.data).toMatchObject({
      id,
      taxId: null,
      foreign: { taxId: '123456789', country: 'US' },
    });
    directory.update.mockResolvedValue({ ...abroad, name: 'Globex LLC' });
    await controller.update(id, { name: 'Globex LLC' }, request());
    expect(directory.update).toHaveBeenCalledWith(
      scope,
      { id },
      expect.objectContaining({ name: 'Globex LLC' }),
    );
    directory.remove.mockResolvedValue(true);
    await controller.remove(id, request());
    expect(directory.remove).toHaveBeenCalledWith(scope, { id });
  });

  it('answers 404 for an unknown customer and for a document that is not a CPF or CNPJ', async () => {
    directory.find.mockResolvedValue(null);
    await expect(
      controller.get('11222333000181', request()),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(controller.get('123', request())).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(directory.find).toHaveBeenCalledTimes(1);
  });

  it('updates only the fields sent and answers 404 when there is nothing to update', async () => {
    directory.update.mockResolvedValue({ ...saved, name: 'Acme S.A.' });
    const result = await controller.update(
      '11222333000181',
      { name: 'Acme S.A.' },
      request(),
    );
    expect(directory.update).toHaveBeenCalledWith(
      { tenantId: TENANT, environment: 'live' },
      { taxId: '11222333000181' },
      { name: 'Acme S.A.', email: undefined },
    );
    expect(result.data.name).toBe('Acme S.A.');
    directory.update.mockResolvedValue(null);
    await expect(
      controller.update('11222333000181', { name: 'X' }, request()),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('removes a customer and answers 404 when it was not saved', async () => {
    directory.remove.mockResolvedValue(true);
    expect(await controller.remove('52998224725', request())).toEqual({
      data: null,
    });
    directory.remove.mockResolvedValue(false);
    await expect(
      controller.remove('52998224725', request()),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('UpdateCustomerDto', () => {
  const errorsOf = async (body: Record<string, unknown>) =>
    (await validate(plainToInstance(UpdateCustomerDto, body))).map(
      (error) => error.property,
    );

  it('accepts a name, an email, or null to clear the email', async () => {
    expect(await errorsOf({ name: ' Acme ' })).toEqual([]);
    expect(await errorsOf({ email: 'a@acme.test' })).toEqual([]);
    expect(await errorsOf({ email: null })).toEqual([]);
  });

  it('rejects a blank or too long name and an invalid email', async () => {
    expect(await errorsOf({ name: '   ' })).toEqual(['name']);
    expect(await errorsOf({ name: 'x'.repeat(301) })).toEqual(['name']);
    expect(await errorsOf({ email: 'not-an-email' })).toEqual(['email']);
  });
});
