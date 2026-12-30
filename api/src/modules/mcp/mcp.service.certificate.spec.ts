import 'reflect-metadata';
import type { AuthContext } from '../auth/auth-context';
import { ITenantMembershipRepository } from '../auth/domain/tenant-membership.repository';
import { missingScopeMessage } from './mcp-client-policy';
import { McpService } from './mcp.service';
import { RedisRateLimiter } from '@/shared/http/redis-rate-limiter';

function membershipSlot(): number {
  const injected = Reflect.getMetadata('self:paramtypes', McpService) as {
    index: number;
    param: unknown;
  }[];
  return injected.find((p) => p.param === ITenantMembershipRepository)!.index;
}

function service(
  memberRole: string | null,
  check?: RedisRateLimiter['check'],
): McpService {
  const deps: unknown[] = Array.from({ length: McpService.length }, () => ({}));
  deps[membershipSlot()] = {
    findByAuthUserAndTenant: () =>
      Promise.resolve(memberRole ? { role: memberRole, isActive: true } : null),
  };
  const types = Reflect.getMetadata(
    'design:paramtypes',
    McpService,
  ) as unknown[];
  if (check) deps[types.indexOf(RedisRateLimiter)] = { check };
  else deps[types.indexOf(RedisRateLimiter)] = undefined;
  return new (McpService as unknown as new (...args: unknown[]) => McpService)(
    ...deps,
  );
}

const call = (svc: McpService, scope: string, name = 'certificate_upload') =>
  svc.getServer().handleRequest(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name,
        arguments: { tax_id: '1', pfx_base64: 'AAAA', password: 'x' },
      },
    },
    {
      scope,
      authUserId: 'user-1',
      activeTenantId: 'tenant-1',
      tenantId: 'tenant-1',
    } as AuthContext,
  );

describe('McpService certificate_upload', () => {
  it('registers certificate_upload behind nfse:certificates', async () => {
    const response = await call(service('admin'), 'nfse:read nfse:write');
    expect(response).toMatchObject({
      result: {
        isError: true,
        content: [
          { type: 'text', text: missingScopeMessage('nfse:certificates') },
        ],
      },
    });
  });

  it('refuses a member without nfse.certificates.manage at call time', async () => {
    const response = await call(
      service('developer'),
      'nfse:read nfse:write nfse:certificates',
    );
    expect(response).toMatchObject({ result: { isError: true } });
  });

  it('takes 10 files a minute from a workspace, upload and replacement together', async () => {
    const counts = new Map<string, number>();
    const svc = service('admin', (key, { max, windowMs }) => {
      expect(windowMs).toBe(60_000);
      const used = (counts.get(key) ?? 0) + 1;
      counts.set(key, used);
      return Promise.resolve({
        allowed: used <= max,
        remaining: Math.max(0, max - used),
        resetAt: 0,
      });
    });
    const texts: string[] = [];
    for (let i = 0; i < 12; i++)
      texts.push(
        JSON.stringify(
          await call(
            svc,
            'nfse:certificates',
            i % 2 ? 'certificate_replace' : 'certificate_upload',
          ),
        ),
      );
    const limited = texts.map((text) =>
      text.includes('envios de certificado por minuto'),
    );
    expect(limited).toEqual([...Array(10).fill(false), true, true]);
    expect([...counts.keys()]).toEqual(['mcp:certificate_file:tenant-1']);
  });
});
