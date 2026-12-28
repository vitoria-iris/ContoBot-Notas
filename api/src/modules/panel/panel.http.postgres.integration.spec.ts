/* eslint-disable @typescript-eslint/no-unsafe-argument */
import { createHmac, randomUUID } from 'node:crypto';
import request from 'supertest';
import {
  bootPlatformAdminApp,
  ORIGIN,
  type PlatformAdminHttp,
} from '../../../test/support/platform-admin-http';

const databaseUrl = process.env.MIGRATION_TEST_DATABASE_URL;
if (
  databaseUrl &&
  (!['localhost', '127.0.0.1'].includes(new URL(databaseUrl).hostname) ||
    !new URL(databaseUrl).pathname.endsWith('_test'))
)
  throw new Error('Panel HTTP spec requires a local _test database');
const describeReal = databaseUrl ? describe : describe.skip;

jest.setTimeout(120_000);
const TOKEN = 'panel-token-for-tests-0123456789abcdef';

interface Office {
  id: string;
  name: string;
  access: string;
  limit: number | null;
  unmanaged: boolean;
  exempt: boolean;
  reference: string | null;
}

describeReal('Panel routes (real AppModule boot, self-hosted)', () => {
  let ctx: PlatformAdminHttp;
  const http = () => request(ctx.app.getHttpServer());
  const panel = { Authorization: `Bearer ${TOKEN}` };
  const as = (who: { cookie: string; csrf: string }) => ({
    Cookie: who.cookie,
    Origin: ORIGIN,
    'X-CSRF-Token': who.csrf,
  });
  const list = async () =>
    (
      (await http().get('/v1/panel/offices').set(panel).expect(200)).body as {
        data: Office[];
      }
    ).data;
  const find = async (id: string) => (await list()).find((o) => o.id === id);
  const invite = (email: string) =>
    http()
      .post('/v1/auth/invite')
      .set(as(ctx.member))
      .send({ email, name: 'Bia', role: 'developer' });

  beforeAll(async () => {
    process.env.PANEL_TOKEN = TOKEN;
    process.env.PANEL_URL = 'https://panel.example.com';
    process.env.APP_URL = 'https://notes.example.com/app';
    ctx = await bootPlatformAdminApp(databaseUrl!, 'self_hosted');
  }, 120_000);
  afterAll(async () => {
    await ctx?.close();
    delete process.env.PANEL_TOKEN;
    delete process.env.PANEL_URL;
    delete process.env.APP_URL;
  }, 30_000);

  it('refuses a request without the exact token, even from a signed-in admin', async () => {
    await http().get('/v1/panel/offices').expect(401);
    await http()
      .get('/v1/panel/offices')
      .set({ Authorization: `Bearer ${TOKEN}x` })
      .expect(401);
    await http().get('/v1/panel/offices').set(as(ctx.admin)).expect(401);
  });

  it('leaves the workspaces that were already here without a limit', async () => {
    expect(await find(ctx.member.tenantId)).toMatchObject({
      unmanaged: true,
      access: 'free',
      limit: null,
    });
  });

  it('creates an office whose person signs in with the e-mail code', async () => {
    const email = `office-${randomUUID()}@example.com`;
    const send = () =>
      http()
        .post('/v1/panel/offices')
        .set(panel)
        .send({ name: 'Escritório A', email });
    const { body } = (await send().expect(201)) as unknown as {
      body: { data: { id: string; url: string } };
    };
    expect(body.data.url).toBe('https://notes.example.com/login');
    expect(await find(body.data.id)).toMatchObject({
      name: 'Escritório A',
      access: 'no_plan',
    });
    const again = await send().expect(422);
    // The panel shows this sentence as it comes.
    expect(JSON.stringify(again.body)).toContain('já tem uma conta no Notas');
    await http()
      .put(`/v1/panel/offices/${body.data.id}/plan`)
      .set(panel)
      .send({ name: 'Inicial', notes: 500 })
      .expect(204);
    expect(await find(body.data.id)).toMatchObject({
      access: 'plan',
      limit: 500,
    });
    await http()
      .delete(`/v1/panel/offices/${body.data.id}/plan`)
      .set(panel)
      .expect(204);
    expect(await find(body.data.id)).toMatchObject({ access: 'no_plan' });
  });

  it('answers 404 for a workspace that does not exist and 400 for a bad limit', async () => {
    await http()
      .patch(`/v1/panel/offices/${randomUUID()}`)
      .set(panel)
      .send({ active: false })
      .expect(404);
    await http()
      .put(`/v1/panel/offices/${ctx.member.tenantId}/plan`)
      .set(panel)
      .send({ name: 'X', notes: -1 })
      .expect(400);
  });

  it('opens the workspace of an external customer once, and links nobody else to it', async () => {
    const reference = randomUUID();
    const email = `ref-${randomUUID()}@example.com`;
    const access = (who: string, ref = reference) =>
      http().post(`/v1/panel/workspaces/${ref}/access`).set(panel).send({
        officeName: 'Escritório B',
        email: who,
        personName: 'Ana',
        notes: 50,
      });
    await access(email).expect(200);
    await access(email).expect(200);
    const linked = (await list()).filter((o) => o.reference === reference);
    expect(linked).toHaveLength(1);
    expect(linked[0]).toMatchObject({ name: 'Escritório B', limit: 50 });
    await access(`someone-${randomUUID()}@example.com`).expect(422);
    await access(email, randomUUID()).expect(422);
    await http()
      .put('/v1/panel/workspaces')
      .set(panel)
      .send({ workspaces: [] })
      .expect(204);
    expect(await find(linked[0].id)).toMatchObject({ access: 'no_plan' });
  });

  it('pausing blocks nothing but new notes, and each workspace sees only itself', async () => {
    await http()
      .patch(`/v1/panel/offices/${ctx.member.tenantId}`)
      .set(panel)
      .send({ active: false })
      .expect(204);
    const mine = await http()
      .get('/v1/panel-quota')
      .set(as(ctx.member))
      .expect(200);
    expect(mine.body).toMatchObject({
      data: { access: 'paused', canManagePlan: true },
    });
    const admins = await http()
      .get('/v1/panel-quota')
      .set(as(ctx.admin))
      .expect(200);
    expect(admins.body).toMatchObject({ data: { access: 'free' } });
    await http().get('/v1/invoices').set(as(ctx.member)).expect(200);
    await http().get('/v1/companies').set(as(ctx.member)).expect(200);
    await http()
      .patch(`/v1/panel/offices/${ctx.member.tenantId}`)
      .set(panel)
      .send({ active: true })
      .expect(204);
    // It was here before the panel, so it is back to having no limit.
    expect(await find(ctx.member.tenantId)).toMatchObject({
      exempt: true,
      limit: null,
    });
  });

  it('lets an office in good standing invite people without an account, and only then', async () => {
    await http()
      .patch(`/v1/panel/offices/${ctx.member.tenantId}`)
      .set(panel)
      .send({ active: false })
      .expect(204);
    await invite(`new-${randomUUID()}@example.com`).expect(403);
    await http()
      .patch(`/v1/panel/offices/${ctx.member.tenantId}`)
      .set(panel)
      .send({ active: true })
      .expect(204);
    const guest = `new-${randomUUID()}@example.com`;
    expect((await invite(guest)).status).toBeLessThan(300);
    const { SignupPolicyService } = jest.requireActual<
      typeof import('@/modules/auth/application/signup-policy.service')
    >('@/modules/auth/application/signup-policy.service');
    const signup = ctx.app.get(SignupPolicyService, { strict: false });
    await expect(signup.assertMayRegister(guest)).resolves.toBeUndefined();
    await expect(
      signup.assertMayRegister(`stranger-${randomUUID()}@example.com`),
    ).rejects.toThrow();
  });

  it('signs a short link to the plan page with the workspace of the session', async () => {
    const res = await http()
      .get('/v1/panel-quota/plan-link')
      .set(as(ctx.member))
      .expect(200);
    const url = new URL((res.body as { data: { url: string } }).data.url);
    expect(url.origin + url.pathname).toBe('https://panel.example.com/link');
    const [version, payload, signature] = url.searchParams.get('t')!.split('.');
    const secret = createHmac('sha256', TOKEN)
      .update('notas-cobranca-v1')
      .digest('hex');
    expect(signature).toBe(
      createHmac('sha256', secret)
        .update(`${version}.${payload}`)
        .digest('base64url'),
    );
    const claims = JSON.parse(
      Buffer.from(payload, 'base64url').toString(),
    ) as Record<string, unknown>;
    expect(claims).toMatchObject({
      aud: 'notas-cobranca',
      orgId: ctx.member.tenantId,
      return: 'https://notes.example.com/app',
    });
    expect(Number(claims.exp) - Number(claims.iat)).toBe(300);
    expect(url.toString()).not.toContain(TOKEN);
  });
});
