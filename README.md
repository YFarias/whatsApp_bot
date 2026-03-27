# WhatsApp Bot

Um app simples para enviar mensagens no WhatsApp com uma lista de contatos.

## Pre-requisitos

- Node.js 18 ou superior
- npm
- Google Chrome/Chromium instalado
- Um WhatsApp ativo no celular

## Como rodar


```bash
npm install
```

```bash
npm start
```

`http://localhost:3000`

## Como conectar o WhatsApp

1. Entre em `http://localhost:3000`.
2. Aguarde aparecer o status **Aguardando QR**.
3. Escaneie o QR Code com o celular:
   WhatsApp -> Configurações -> Aparelhos conectados -> Conectar aparelho.
4. Quando estiver tudo certo, o status muda para **Conectado**.

## Como enviar mensagens

1. Escreva sua mensagem no campo **Mensagem padrão**.
2. Se quiser personalizar, use `{{nome}}` (ex: "Olá {{nome}}, tudo bem?").
3. Cole os contatos no campo **Contatos (JSON)**.
4. Clique em **Disparar Mensagens**.

Exemplo de contatos:

```json
[
  { "nome": "Fulano", "numero": "5511999999999" },
  { "nome": "Ciclano", "numero": "5511888888888" }
]
```

Formato recomendado do número: `55 + DDD + 9 + número`  
Exemplo: `5511999999999`

## API (resumo rápido)

- `GET /whatsapp/status`: mostra status da conexão e QR (quando disponível).
- `POST /enviar`: faz o envio para a lista de contatos.

## Se algo der errado

- QR não apareceu:
  - Recarregue a página.
  - Reinicie o servidor (`Ctrl + C` e depois `npm start`).
- Não conecta:
  - Feche e abra o app de novo.
  - Se aparecer `The browser is already running...`, finalize processos antigos do bot/Chrome de teste e rode `npm start` novamente.
  - Se necessário, apague as pastas `.wwebjs_auth` e `.wwebjs_cache` para gerar um novo QR.
- Erro no envio:
  - Confirme se o status está **Conectado**.
  - Confira o JSON dos contatos.
  - Verifique o formato dos números.
