import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import {
  Controller,
  Get,
  Logger as NestLogger,
  Module,
  Param,
  Res,
} from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { Response } from 'express';
import { Logger, PARAMS_PROVIDER_TOKEN, type Params } from 'nestjs-pino';
import { AppLoggingModule, redactDownloadLinks } from './logging.module';

const TOKEN = randomBytes(32).toString('base64url');
const PACKAGE = `${Buffer.from('{"t":"ficticio","m":"2026-12"}').toString('base64url')}.${randomBytes(32).toString('base64url')}`;
const SIGNATURE = randomBytes(32).toString('hex');
const SIGNED = `https://arquivos.example.com/nota.pdf?X-Amz-Date=20261230T000000Z&X-Amz-Signature=${SIGNATURE}&x-id=GetObject`;

@Controller()
class LinksController {
  private readonly logger = new NestLogger('links');

  @Get('d/:token')
  page(@Param('token') token: string, @Res() res: Response): void {
    res.redirect(302, `/d/${token}/pdf`);
  }
  @Get('d/:token/pdf')
  file(@Res() res: Response): void {
    res.redirect(302, SIGNED);
  }
  @Get('v1/invoice-package-links/:token')
  month(@Param('token') token: string): string {
    this.logger.warn(
      { err: new Error(`falha em /v1/invoice-package-links/${token}`) },
      `sem arquivo: https://api.example.com/d/${TOKEN}.`,
    );
    return 'ok';
  }
  @Get('v1/outra')
  other(): string {
    throw new Error(
      `falha ao abrir https://api.example.com/d/${TOKEN}/xml e ${SIGNED}`,
    );
  }
}

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      ignoreEnvFile: true,
      load: [() => ({ logging: { level: 'info', pretty: false } })],
    }),
    AppLoggingModule,
  ],
  controllers: [LinksController],
})
class LinksApp {}

describe('download links in the log', () => {
  let app: NestExpressApplication;
  let base: string;
  let lines: string[] = [];

  beforeAll(async () => {
    const stream = new Writable({
      write(chunk: Buffer | string, _encoding, done) {
        lines.push(chunk.toString());
        done();
      },
    });
    const build = () => Test.createTestingModule({ imports: [LinksApp] });
    // The real options of the module; only where the lines go is changed.
    const params = (await build().compile()).get<Params>(
      PARAMS_PROVIDER_TOKEN,
      { strict: false },
    );
    const module = await build()
      .overrideProvider(PARAMS_PROVIDER_TOKEN)
      .useValue({ ...params, pinoHttp: [params.pinoHttp, stream] })
      .compile();
    app = module.createNestApplication<NestExpressApplication>();
    app.useLogger(app.get(Logger));
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
  });
  afterAll(() => app.close());
  beforeEach(() => {
    lines = [];
  });

  const logOf = async (path: string, headers: Record<string, string> = {}) => {
    await fetch(`${base}${path}`, { headers, redirect: 'manual' });
    for (let i = 0; i < 50 && !lines.join('').includes('"responseTime"'); i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    const log = lines.join('');
    // Really the access log, and still valid JSON.
    expect(log).toContain('"method":"GET"');
    for (const line of log.split('\n').filter(Boolean)) JSON.parse(line);
    return log;
  };

  it.each([
    ['the invoice link', `/d/${TOKEN}`],
    ['the invoice file', `/d/${TOKEN}/pdf`],
    ['another letter case', `/D/${TOKEN}/pdf`],
    [
      'an escaped character',
      `/d/%${TOKEN.charCodeAt(0).toString(16)}${TOKEN.slice(1)}/pdf`,
    ],
    ['a longer value', `/d/${TOKEN}x/pdf`],
    ['the month package', `/v1/invoice-package-links/${PACKAGE}`],
    ['an unknown address', `/v1/d/${TOKEN}/zip`],
    ['a query value', `/v1/outra?next=/d/${TOKEN}/xml`],
    [
      'an escaped query value',
      `/v1/outra?next=${encodeURIComponent(`https://api.example.com/v1/invoice-package-links/${PACKAGE}`)}`,
    ],
    ['an error message', '/v1/outra'],
  ])('keeps the secret out of the log: %s', async (_case, path) => {
    const log = await logOf(path);
    expect(log).not.toContain(TOKEN.slice(1));
    expect(log).not.toContain(PACKAGE);
    expect(log).not.toContain(PACKAGE.split('.')[1]);
    expect(log).not.toContain(SIGNATURE);
  });

  it('keeps it out when the browser says where the visit came from', async () => {
    const log = await logOf('/v1/nada', {
      referer: `https://api.example.com/d/${TOKEN}/pdf`,
      'x-original-url': `/v1/invoice-package-links/${PACKAGE}`,
    });
    expect(log).toContain('/d/[REDACTED]/pdf');
    expect(log).not.toContain(TOKEN);
    expect(log).not.toContain(PACKAGE);
  });

  it('still says which address was called', async () => {
    expect(await logOf(`/d/${TOKEN}/pdf`)).toContain(
      '"url":"/d/[REDACTED]/pdf"',
    );
    lines = [];
    expect(await logOf(`/v1/invoice-package-links/${PACKAGE}`)).toContain(
      '"url":"/v1/invoice-package-links/[REDACTED]"',
    );
    lines = [];
    expect(await logOf('/v1/companies/abc?page=2')).toContain(
      '"url":"/v1/companies/abc?page=2"',
    );
  });

  it('leaves the rest of a line alone', () => {
    for (const text of [
      '/usr/d/arquivo.js',
      'at run (/app/node_modules/d/index.js:1:1)',
      '/v1/invoices/7659d97e-4409-40f8-9e98-ed2364fb14bc',
      '{"msg":"invoice-package-links"}',
    ])
      expect(redactDownloadLinks(text)).toBe(text);
  });
});
