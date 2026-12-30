# Publicar na VPS com EasyPanel (Hostinger)

Arquivo: `deploy/docker-compose.easypanel.yml`. Ele sobe API, worker, painel, PostgreSQL, Redis, calculadora de tributos
(RTC) e um S3 local (os XML e PDF ficam no volume `s3data`). Não publica portas: o Traefik do EasyPanel cuida do HTTPS.

> Status: **não testado no EasyPanel ainda**. Ajustes de rede e de domínio podem ser necessários no primeiro deploy.

## 1. Domínios

Dois subdomínios apontando (registro A) para o IP da VPS:

| Serviço | Exemplo | Porta | Para que serve |
| --- | --- | --- | --- |
| `web` | `notas.contobot.com.br` | 3000 | Painel que as pessoas abrem no navegador |
| `api` | `api-notas.contobot.com.br` | 3000 | API pública, links de download nos e-mails e webhooks |

Para testar sem domínio próprio, use os endereços gerados pelo EasyPanel (HTTPS incluso).

## 2. Variáveis de ambiente

Gere o arquivo base com `node scripts/setup-env.mjs` (cria senhas e chaves) e copie o conteúdo de `deploy/.env` para o
EasyPanel. Acrescente ou ajuste:

```dotenv
DEPLOYMENT_MODE=self_hosted
APP_ORIGIN=https://notas.contobot.com.br
PUBLIC_API_URL=https://api-notas.contobot.com.br
PLATFORM_ADMIN_EMAILS=seu-email@exemplo.com
AUTH_SIGNUP_MODE=closed

# Armazenamento: S3 local do compose
STORAGE_PROVIDER=s3
STORAGE_S3_BUCKET=contobot-notas
STORAGE_S3_ENDPOINT=http://s3:4566
STORAGE_S3_REGION=us-east-1
STORAGE_S3_ACCESS_KEY_ID=<gere>
STORAGE_S3_SECRET_ACCESS_KEY=<gere>
STORAGE_S3_FORCE_PATH_STYLE=true

# Começar sem certificado e sem Receita
NFSE_TEST_PROVIDER=fake
# Modo escritório (uma procuração para várias empresas). Veja o aviso abaixo.
NFSE_PROXY_MODE_ENABLED=true

# E-mail (o login é por código enviado por e-mail)
EMAIL_PROVIDER=smtp
SMTP_URL=smtp://usuario:senha@smtp.exemplo.com:587
EMAIL_FROM=ContoBot Notas <noreply@contobot.com.br>
```

## 3. Subir

1. EasyPanel → novo projeto → serviço **Docker Compose** → repositório `vitoria-iris/ContoBot-Notas`, branch `estavel`,
   **Build Path** `/deploy` e arquivo `docker-compose.easypanel.yml` (assim o `.env` do EasyPanel fica ao lado do compose).
2. Cole as variáveis e adicione os dois domínios.
3. Deploy automático: em Deployments, copie a URL de **Deployment Trigger** e cadastre no GitHub em Settings → Webhooks
   (JSON, só evento push). Cada promoção para a `estavel` publica sozinha. Trate a URL como segredo.
4. O primeiro build demora (calculadora RTC em Java, painel e API) e precisa de cerca de 3 GB livres em disco.

## Avisos

- **Modo escritório.** O `deploy/README.md` diz que `NFSE_PROXY_MODE_ENABLED` só deve ser ligado depois de confirmar com
  o governo as premissas da procuração. Em emissão real (produção), confirme isso antes de usar com clientes.
- **Certificado real.** Só envie certificado A1 de cliente depois de trocar o painel para HTTPS com senha e de decidir
  quem tem acesso à VPS.
- **IP da Hostinger.** Antes de emitir de verdade, teste se o governo aceita o IP. Se bloquear, veja
  `docs/fiscal/runbooks/proxy-governo.md`.
