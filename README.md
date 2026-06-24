# Portal de Autenticação por OTP

Sistema web de autenticação sem senha (_passwordless_), baseado em código OTP de 7 dígitos enviado por e-mail. Construído com foco em segurança no processo de autenticação.

---

## Índice

- [Arquitetura](#arquitetura)
- [Fluxo de autenticação](#fluxo-de-autenticação)
- [Mecanismos de segurança](#mecanismos-de-segurança)
- [Como executar](#como-executar)
- [Gerenciar usuários](#gerenciar-usuários)
- [Gerenciar bloqueios](#gerenciar-bloqueios)
- [Configuração avançada](#configuração-avançada)

---

## Arquitetura

```
┌─────────────────────────────────────────────────────┐
│                     Docker Compose                  │
│                                                     │
│  ┌──────────┐    ┌──────────┐    ┌───────────────┐  │
│  │ frontend │    │ backend  │    │   mailhog     │  │
│  │  Nginx   │───▶│ Node.js  │    │ (SMTP + UI)   │  │
│  │ porta 80 │    │ porta    │    │ porta 8025    │  │
│  └──────────┘    │  3001    │    └───────────────┘  │
│                  └────┬─────┘                       │
│                       │                             │
│              ┌────────┴────────┐                    │
│              │                 │                    │
│        ┌─────▼────┐    ┌───────▼──┐                 │
│        │ postgres │    │  redis   │                 │
│        │  banco   │    │  cache   │                 │
│        └──────────┘    └──────────┘                 │
└─────────────────────────────────────────────────────┘
```

| Serviço    | Tecnologia              | Função                                      |
|------------|-------------------------|---------------------------------------------|
| `frontend` | React + TypeScript + Nginx | SPA servida pelo Nginx; proxy reverso para o backend |
| `backend`  | Node.js + Express + TypeScript | API REST com toda a lógica de autenticação |
| `postgres` | PostgreSQL 16           | Usuários autorizados, OTPs, sessões, auditoria |
| `redis`    | Redis 7                 | Rate limiting e cooldown de e-mail          |
| `mailhog`  | MailHog                 | Servidor SMTP local para desenvolvimento (captura e-mails) |

### Stack de tecnologias

**Backend**
- `express` — framework HTTP
- `pg` — driver PostgreSQL
- `ioredis` — cliente Redis
- `nodemailer` — envio de e-mail via SMTP (desenvolvimento / MailHog)
- `resend` — envio de e-mail via API Resend (produção)
- `helmet` — headers de segurança HTTP
- `cookie-parser` — leitura de cookies `httpOnly`
- `crypto` (nativo Node.js) — geração de OTP e hashing

**Frontend**
- `react` + `react-router-dom` — SPA com rotas protegidas
- `typescript` — tipagem estática
- `vite` — build tool

---

## Fluxo de autenticação

```
Usuário              Frontend              Backend              Banco/Redis
   │                    │                    │                      │
   │  digita e-mail     │                    │                      │
   │──────────────────▶│                    │                      │
   │                    │  POST /request-otp │                      │
   │                    │──────────────────▶│                      │
   │                    │                    │  verifica e-mail     │
   │                    │                    │─────────────────────▶│
   │                    │                    │  define cooldown     │
   │                    │                    │  (Redis, 3 min)      │
   │                    │                    │  gera OTP            │
   │                    │                    │  invalida OTPs       │
   │                    │                    │  anteriores          │
   │                    │                    │  salva hash do OTP   │
   │                    │                    │─────────────────────▶│
   │                    │                    │  envia e-mail        │
   │                    │◀──────────────────│                      │
   │  resposta genérica │                    │                      │
   │◀──────────────────│                    │                      │
   │                    │                    │                      │
   │  digita OTP        │                    │                      │
   │──────────────────▶│                    │                      │
   │                    │  POST /verify-otp  │                      │
   │                    │──────────────────▶│                      │
   │                    │                    │  busca OTP do user   │
   │                    │                    │  FOR UPDATE (lock)   │
   │                    │                    │─────────────────────▶│
   │                    │                    │  valida hash,        │
   │                    │                    │  validade, uso       │
   │                    │                    │  marca como usado    │
   │                    │                    │  invalida sessões    │
   │                    │                    │  anteriores          │
   │                    │                    │  cria nova sessão    │
   │                    │                    │─────────────────────▶│
   │                    │◀──────────────────│                      │
   │                    │  Set-Cookie:       │                      │
   │                    │  auth_session=...  │                      │
   │  página welcome    │                    │                      │
   │◀──────────────────│                    │                      │
```

---

## Mecanismos de segurança

### 1. OTP de 7 dígitos criptograficamente seguro

O código é gerado com `crypto.randomInt()` do Node.js — função que utiliza fonte de entropia do sistema operacional, diferente de `Math.random()` que é pseudoaleatório e previsível.

```typescript
// backend/src/services/otpService.ts
const n = crypto.randomInt(1_000_000, 10_000_000); // sempre 7 dígitos
```

### 2. OTP nunca armazenado em texto claro

O código é armazenado no banco como **HMAC-SHA256**, usando um segredo definido na variável `OTP_SECRET`. Mesmo que o banco seja comprometido, os códigos não podem ser recuperados.

```typescript
function hashCode(code: string): string {
  return crypto.createHmac('sha256', config.otp.secret).update(code).digest('hex');
}
```

A verificação recalcula o hash e compara — o código original nunca é guardado.

### 3. Verificação atômica do OTP (sem race condition)

A operação de verificar e marcar o OTP como usado é feita dentro de uma **transação com `SELECT FOR UPDATE`**, que trava a linha no banco durante a transação. Isso impede que duas requisições simultâneas usem o mesmo OTP.

```sql
BEGIN;
SELECT id, expires_at, used_at, invalidated_at
FROM otp_codes
WHERE user_id = $1 AND code_hash = $2
FOR UPDATE;         -- bloqueia a linha para outros processos
UPDATE otp_codes SET used_at = NOW() WHERE id = $3;
COMMIT;
```

### 4. OTP de uso único

Após verificação bem-sucedida, o campo `used_at` é preenchido. Qualquer tentativa de reutilização retorna erro genérico. OTPs anteriores do mesmo usuário são invalidados (`invalidated_at`) ao gerar um novo código.

### 5. Sessão armazenada em cookie HttpOnly

O token de sessão **nunca é acessível pelo JavaScript da página**. Ele vive apenas no cookie com as flags:

```
Set-Cookie: auth_session=<token>; HttpOnly; SameSite=Strict; Path=/
```

- `HttpOnly` — JavaScript não consegue ler (`document.cookie` não mostra)
- `SameSite=Strict` — cookie não é enviado em requisições cross-site (proteção CSRF)

Em produção com HTTPS, adicionar também `Secure` no cookie (ver [Configuração avançada](#configuração-avançada)).

### 6. Token de sessão com hash no banco

O token enviado ao browser é um valor aleatório de 32 bytes (64 caracteres hex). O que fica gravado no banco é o **HMAC-SHA256 desse token**, não o valor em si.

```typescript
const token = crypto.randomBytes(32).toString('hex'); // vai pro cookie
const tokenHash = hashToken(token);                   // vai pro banco
```

### 7. Sem sessões simultâneas

Ao gerar uma nova sessão (após OTP bem-sucedido), todas as sessões anteriores do mesmo usuário são invalidadas na mesma transação:

```sql
BEGIN;
UPDATE sessions SET invalidated_at = NOW() WHERE user_id = $1 AND invalidated_at IS NULL;
INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3);
COMMIT;
```

### 8. Sessão com expiração de 24 horas

Toda sessão tem um campo `expires_at`. A validação no backend verifica `expires_at > NOW()` a cada requisição protegida. Não há renovação automática — após 24h, um novo OTP é obrigatório.

### 9. Resposta genérica para e-mails não cadastrados

Independentemente de o e-mail existir ou não no banco, a resposta ao cliente é idêntica:

```json
{ "message": "Se o e-mail estiver cadastrado, você receberá um código em breve." }
```

Isso impede **enumeração de usuários** (user enumeration attack). A tentativa de OTP com e-mail inexistente é registrada silenciosamente no log de auditoria.

### 10. Cooldown de 3 minutos por e-mail

Um mesmo endereço de e-mail só pode solicitar um novo OTP após 3 minutos. Controlado via Redis com TTL:

```
SET rl:email:<email> 1 EX 180
```

O botão "Reenviar" no frontend também fica bloqueado por 3 minutos, com contagem regressiva exibida.

### 11. Rate limiting por IP — solicitação de OTP

Limita requisições ao endpoint `/request-otp` por endereço IP:

| Parâmetro | Valor padrão |
|-----------|-------------|
| Máximo de requests | 10 |
| Janela de tempo | 10 minutos |
| Duração do bloqueio | 15 minutos |

Protege contra scripts que tentam solicitar OTPs para muitos e-mails distintos a partir do mesmo IP.

### 12. Rate limiting por IP — verificação de OTP

Limita tentativas no endpoint `/verify-otp` por endereço IP:

| Parâmetro | Valor padrão |
|-----------|-------------|
| Máximo de tentativas | 10 |
| Janela de tempo | 5 minutos |
| Duração do bloqueio | 15 minutos |

Protege contra força bruta de códigos OTP. Com 10⁷ combinações possíveis e máximo de 10 tentativas por janela, é computacionalmente inviável descobrir um OTP por força bruta.

### 13. Logs de auditoria

Todas as operações relevantes são registradas na tabela `audit_logs` com evento, IP de origem, e-mail e timestamp:

| Evento | Quando ocorre |
|--------|---------------|
| `OTP_REQUESTED` | OTP gerado e e-mail enviado |
| `OTP_REQUEST_UNKNOWN_EMAIL` | Tentativa com e-mail não cadastrado |
| `OTP_VERIFIED` | OTP verificado com sucesso |
| `OTP_INVALID` | OTP incorreto informado |
| `OTP_EXPIRED` | OTP correto mas fora do prazo |
| `OTP_ALREADY_USED` | Tentativa de reutilizar OTP |
| `SESSION_CREATED` | Nova sessão criada |
| `SESSION_INVALIDATED` | Sessão invalidada |
| `LOGOUT` | Usuário fez logout |
| `RATE_LIMIT_OTP_REQUEST` | IP bloqueado por excesso de requests de OTP |
| `RATE_LIMIT_OTP_VERIFY` | IP bloqueado por excesso de tentativas de verificação |
| `EMAIL_COOLDOWN_ACTIVE` | Tentativa de novo OTP antes do cooldown expirar |

### 14. Headers de segurança HTTP

O backend usa `helmet` e o Nginx adiciona headers adicionais:

| Header | Valor | Proteção |
|--------|-------|----------|
| `X-Frame-Options` | `DENY` | Clickjacking |
| `X-Content-Type-Options` | `nosniff` | MIME sniffing |
| `Content-Security-Policy` | `default-src 'self'` | XSS, injeção de conteúdo |
| `Referrer-Policy` | `strict-origin-when-cross-origin` | Vazamento de URL |
| `Strict-Transport-Security` | `max-age=15552000` | Força HTTPS (quando ativo) |

---

## Como executar

### Pré-requisitos

- Docker e Docker Compose instalados

### 1. Clonar e configurar

```bash
# Copiar o arquivo de variáveis de ambiente
cp .env.example .env
```

Para desenvolvimento local, o `.env` já vem preenchido com valores funcionais apontando para o MailHog.

### 2. Subir os serviços

```bash
docker compose up --build
```

| URL | Descrição |
|-----|-----------|
| `http://localhost` | Portal de autenticação |
| `http://localhost:8025` | MailHog — visualizar e-mails enviados |

### 3. Parar os serviços

```bash
# Para sem remover dados
docker compose down

# Para e remove volumes (apaga banco e cache)
docker compose down -v
```

---

## Gerenciar usuários

O sistema usa uma **lista de usuários autorizados** no banco de dados. Apenas e-mails cadastrados conseguem receber OTP e autenticar.

### Conectar ao banco

```bash
docker compose exec postgres psql -U auth_user -d auth_db
```

### Listar todos os usuários

```sql
SELECT id, email, is_active, created_at
FROM users
ORDER BY created_at DESC;
```

### Adicionar um usuário

```sql
INSERT INTO users (email) VALUES ('novo@email.com');
```

### Adicionar múltiplos usuários de uma vez

```sql
INSERT INTO users (email) VALUES
  ('alice@empresa.com'),
  ('bob@empresa.com'),
  ('carol@empresa.com')
ON CONFLICT (email) DO NOTHING;
```

O `ON CONFLICT DO NOTHING` evita erro caso o e-mail já exista.

### Desativar um usuário (sem excluir)

O usuário não consegue mais autenticar, mas o histórico é preservado:

```sql
UPDATE users SET is_active = FALSE WHERE email = 'usuario@email.com';
```

### Reativar um usuário

```sql
UPDATE users SET is_active = TRUE WHERE email = 'usuario@email.com';
```

### Excluir um usuário permanentemente

```sql
DELETE FROM users WHERE email = 'usuario@email.com';
```

> As tabelas `otp_codes` e `sessions` têm `ON DELETE CASCADE`, então os dados relacionados são removidos automaticamente.

### Invalidar a sessão ativa de um usuário

Útil quando uma conta é comprometida ou o usuário precisa ser forçado a re-autenticar:

```sql
UPDATE sessions
SET invalidated_at = NOW()
WHERE user_id = (SELECT id FROM users WHERE email = 'usuario@email.com')
  AND invalidated_at IS NULL;
```

---

## Gerenciar bloqueios

Os bloqueios são armazenados no Redis com TTL automático. Todos expiram sozinhos, mas você pode removê-los manualmente.

### Conectar ao Redis

```bash
docker compose exec redis redis-cli
```

Ou executar um comando direto sem entrar no shell interativo:

```bash
docker compose exec redis redis-cli <COMANDO>
```

---

### Listar todos os bloqueios ativos

```bash
# Ver todas as chaves de rate limit
docker compose exec redis redis-cli KEYS "rl:*"
```

Exemplo de saída:
```
rl:block:otp_ver:192.168.1.10     ← IP bloqueado por excesso de verificações
rl:block:otp_req:192.168.1.20     ← IP bloqueado por excesso de requests
rl:count:otp_ver:192.168.1.10     ← contador de verificações do IP
rl:count:otp_req:192.168.1.20     ← contador de requests do IP
rl:email:usuario@email.com         ← cooldown de 3 min para este e-mail
```

### Ver tempo restante de um bloqueio

```bash
# Bloqueio de verificação para um IP específico
docker compose exec redis redis-cli TTL "rl:block:otp_ver:192.168.1.10"

# Bloqueio de request para um IP específico
docker compose exec redis redis-cli TTL "rl:block:otp_req:192.168.1.10"

# Cooldown de e-mail
docker compose exec redis redis-cli TTL "rl:email:usuario@email.com"
```

> O retorno é em **segundos**. `-2` significa que a chave não existe (sem bloqueio).

---

### Remover o bloqueio de um IP específico

Se um usuário legítimo foi bloqueado por excesso de tentativas:

```bash
# Substitua pelo IP real do usuário
IP="192.168.1.10"

# Remove bloqueio de verificação de OTP
docker compose exec redis redis-cli DEL "rl:block:otp_ver:$IP"

# Remove bloqueio de requisição de OTP
docker compose exec redis redis-cli DEL "rl:block:otp_req:$IP"

# Remove o contador (para zerar a contagem junto com o bloqueio)
docker compose exec redis redis-cli DEL "rl:count:otp_ver:$IP" "rl:count:otp_req:$IP"
```

Ou tudo de uma vez para um IP:

```bash
IP="192.168.1.10"
docker compose exec redis redis-cli DEL \
  "rl:block:otp_ver:$IP" \
  "rl:block:otp_req:$IP" \
  "rl:count:otp_ver:$IP" \
  "rl:count:otp_req:$IP"
```

### Remover o cooldown de e-mail de um usuário

Se o usuário precisa receber um novo OTP antes dos 3 minutos expirarem:

```bash
docker compose exec redis redis-cli DEL "rl:email:usuario@email.com"
```

### Remover todos os bloqueios de uma vez

```bash
# Lista as chaves e remove todas (CUIDADO: afeta todos os bloqueios ativos)
docker compose exec redis redis-cli --scan --pattern "rl:block:*" \
  | xargs -r docker compose exec -T redis redis-cli DEL
```

### Limpar absolutamente tudo no Redis

Remove todos os bloqueios, contadores e cooldowns:

```bash
docker compose exec redis redis-cli FLUSHDB
```

> **Atenção:** isso remove **todos os dados do Redis**, incluindo contadores ativos. Use apenas em ambiente de desenvolvimento ou em situações de emergência.

---

## Ver logs de auditoria

### Tentativas com e-mails não cadastrados (detecção de enumeração)

```sql
SELECT ip_address, email, created_at
FROM audit_logs
WHERE event_type = 'OTP_REQUEST_UNKNOWN_EMAIL'
ORDER BY created_at DESC
LIMIT 50;
```

### IPs que atingiram o rate limit

```sql
SELECT ip_address, event_type, COUNT(*) AS ocorrencias, MAX(created_at) AS ultima_vez
FROM audit_logs
WHERE event_type IN ('RATE_LIMIT_OTP_REQUEST', 'RATE_LIMIT_OTP_VERIFY')
GROUP BY ip_address, event_type
ORDER BY ocorrencias DESC;
```

### Histórico de autenticações de um usuário

```sql
SELECT event_type, ip_address, created_at
FROM audit_logs
WHERE email = 'usuario@email.com'
ORDER BY created_at DESC
LIMIT 30;
```

### Tentativas de OTP inválido nas últimas 24 horas

```sql
SELECT ip_address, email, COUNT(*) AS tentativas
FROM audit_logs
WHERE event_type IN ('OTP_INVALID', 'OTP_EXPIRED', 'OTP_ALREADY_USED')
  AND created_at > NOW() - INTERVAL '24 hours'
GROUP BY ip_address, email
ORDER BY tentativas DESC;
```

---

## Configuração avançada

### Variáveis de ambiente

| Variável | Padrão | Descrição |
|----------|--------|-----------|
| `POSTGRES_DB` | `auth_db` | Nome do banco de dados |
| `POSTGRES_USER` | `auth_user` | Usuário do banco |
| `POSTGRES_PASSWORD` | — | Senha do banco (**obrigatório trocar em produção**) |
| `OTP_SECRET` | — | Segredo para HMAC do OTP (**obrigatório trocar em produção**) |
| `SESSION_SECRET` | — | Segredo para HMAC do token de sessão (**obrigatório trocar em produção**) |
| `EMAIL_PROVIDER` | `smtp` | Provedor de e-mail: `smtp` (MailHog/dev) ou `resend` (produção) |
| `EMAIL_FROM` | `noreply@auth.local` | Endereço remetente (deve ser domínio verificado no Resend quando `EMAIL_PROVIDER=resend`) |
| `EMAIL_FROM_NAME` | — | Nome exibido no campo "De:" — ex: `Portal de Autenticação` (opcional) |
| `RESEND_API_KEY` | — | Chave da API Resend — obrigatório quando `EMAIL_PROVIDER=resend` |
| `SMTP_HOST` | `mailhog` | Host do servidor SMTP — usado quando `EMAIL_PROVIDER=smtp` |
| `SMTP_PORT` | `1025` | Porta SMTP |
| `SMTP_SECURE` | `false` | Usar TLS (`true` para porta 465) |
| `SMTP_USER` | — | Usuário SMTP (opcional) |
| `SMTP_PASS` | — | Senha SMTP (opcional) |
| `OTP_DURATION_SECONDS` | `300` | Validade do OTP (5 minutos) |
| `OTP_COOLDOWN_SECONDS` | `180` | Cooldown por e-mail e botão reenviar (3 minutos) |
| `SESSION_DURATION_SECONDS` | `86400` | Duração da sessão (24 horas) |
| `OTP_REQUEST_IP_MAX` | `10` | Máximo de requests de OTP por IP |
| `OTP_REQUEST_IP_WINDOW_SECONDS` | `600` | Janela para o limite acima (10 minutos) |
| `OTP_VERIFY_IP_MAX` | `10` | Máximo de verificações de OTP por IP |
| `OTP_VERIFY_IP_WINDOW_SECONDS` | `300` | Janela para o limite acima (5 minutos) |
| `RATE_LIMIT_BLOCK_SECONDS` | `900` | Duração do bloqueio por IP (15 minutos) |

### Gerar segredos seguros para produção

```bash
# Gerar OTP_SECRET
openssl rand -hex 32

# Gerar SESSION_SECRET
openssl rand -hex 32
```

### Configurar e-mail real

#### Opção 1 — Resend (recomendado para produção)

1. Crie uma conta em [resend.com](https://resend.com)
2. Gere uma API key em **API Keys**
3. Adicione e verifique seu domínio em **Domains** (adicione os registros SPF, DKIM e DMARC no seu provedor DNS)
4. Configure o `.env`:

```env
EMAIL_PROVIDER=resend
RESEND_API_KEY=re_xxxxxxxxxxxxxxxxxxxxxxxxxxxx
EMAIL_FROM=noreply@seudominio.com
```

> Sem domínio verificado, use `onboarding@resend.dev` como `EMAIL_FROM` — porém apenas o e-mail dono da conta Resend receberá as mensagens (útil somente para testes iniciais).

#### Opção 2 — SMTP com Gmail

```env
EMAIL_PROVIDER=smtp
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=seu@gmail.com
SMTP_PASS=sua_senha_de_app
EMAIL_FROM=seu@gmail.com
```

> No Gmail, use uma [Senha de App](https://myaccount.google.com/apppasswords), não a senha da conta.

### Produção com HTTPS

Para habilitar o flag `Secure` no cookie (necessário com HTTPS), edite [backend/src/routes/auth.ts](backend/src/routes/auth.ts):

```typescript
res.cookie(config.session.cookieName, token, {
  httpOnly: true,
  sameSite: 'strict',
  secure: true,      // ← alterar para true em produção com HTTPS
  maxAge: config.session.durationSeconds * 1000,
});
```
