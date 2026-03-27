const express = require("express");
const fs = require("fs/promises");
const path = require("path");
const { execFile } = require("child_process");
const { promisify } = require("util");
const QRCode = require("qrcode");
const { Client, LocalAuth } = require("whatsapp-web.js");

const app = express();
const PORT = process.env.PORT || 3000;
const MAX_INIT_RETRIES = 5;
const INIT_RETRY_DELAY_MS = 5000;
const LOCK_RECOVERY_DELAY_MS = 2000;
const AUTH_DATA_PATH = path.join(__dirname, ".wwebjs_auth");
const AUTH_CLIENT_ID = process.env.WHATSAPP_CLIENT_ID;
const AUTH_SESSION_DIR = path.join(
  AUTH_DATA_PATH,
  AUTH_CLIENT_ID ? `session-${AUTH_CLIENT_ID}` : "session"
);
const execFileAsync = promisify(execFile);

app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

let whatsappClient;
let initInProgress = false;
let isReady = false;
let connectionState = "initializing";
let currentQrCodeDataUrl = null;
let activeClientInstanceId = 0;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isSessionLockError(message) {
  return (
    /browser is already running/i.test(message) &&
    (/userDataDir/i.test(message) || /wwebjs_auth/i.test(message))
  );
}

async function cleanupSessionLockFiles(sessionDir) {
  const lockFiles = [
    "lockfile",
    "SingletonLock",
    "SingletonCookie",
    "SingletonSocket",
    "DevToolsActivePort",
  ];

  await Promise.all(
    lockFiles.map(async (file) => {
      try {
        await fs.rm(path.join(sessionDir, file), { force: true });
      } catch (_error) {
        // Ignora lock inexistente/inacessivel
      }
    })
  );
}

async function killWindowsChromeByUserDataDir(userDataDir) {
  if (process.platform !== "win32") return 0;

  const escapedUserDataDir = userDataDir.replace(/'/g, "''");
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$targetDir = '${escapedUserDataDir}'`,
    "$killed = 0",
    "$procs = Get-CimInstance Win32_Process | Where-Object {",
    "  $_.Name -eq 'chrome.exe' -and $_.CommandLine -like '*--user-data-dir*' -and $_.CommandLine -like \"*$targetDir*\"",
    "}",
    "foreach ($p in $procs) {",
    "  try { Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop; $killed++ } catch {}",
    "}",
    "Write-Output $killed",
  ].join("; ");

  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { windowsHide: true }
  );

  const killedCount = Number.parseInt((stdout || "").trim(), 10);
  return Number.isNaN(killedCount) ? 0 : killedCount;
}

async function tryRecoverFromSessionLock(errorMessage) {
  if (!isSessionLockError(errorMessage)) return false;

  console.warn("[WhatsApp] Lock de sessao detectado. Tentando destravar automaticamente...");

  try {
    const killed = await killWindowsChromeByUserDataDir(AUTH_SESSION_DIR);
    if (killed > 0) {
      console.warn(`[WhatsApp] ${killed} processo(s) Chrome vinculados a sessao foram encerrados.`);
    }
  } catch (error) {
    console.warn("[WhatsApp] Nao foi possivel encerrar processos Chrome automaticamente:", error?.message || error);
  }

  await cleanupSessionLockFiles(AUTH_SESSION_DIR);
  await sleep(LOCK_RECOVERY_DELAY_MS);

  return true;
}

function randomDelayMs(minSeconds = 5, maxSeconds = 10) {
  const min = minSeconds * 1000;
  const max = maxSeconds * 1000;
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function normalizeBrazilNumber(rawNumber) {
  const digits = (rawNumber || "").toString().replace(/\D/g, "");

  // BR: 55 + DDD(2) + 9 + numero(8) => 13 digitos
  // Alguns contatos podem vir sem o 9 (12 digitos). Tentamos corrigir.
  if (/^55\d{10}$/.test(digits)) {
    return `${digits.slice(0, 4)}9${digits.slice(4)}`;
  }

  return digits;
}

async function resolveChatId(client, numberDigits) {
  // 1) Caminho oficial do whatsapp-web.js: resolve o ID real do usuario
  try {
    const numberId = await client.getNumberId(numberDigits);
    if (numberId?._serialized) {
      return numberId._serialized;
    }
  } catch (error) {
    console.warn(`[Envio] getNumberId falhou para ${numberDigits}:`, error?.message || error);
  }

  // 2) Fallback padrao historico
  return `${numberDigits}@c.us`;
}

function createWhatsAppClient(instanceId) {
  const client = new Client({
    authStrategy: new LocalAuth({
      ...(AUTH_CLIENT_ID ? { clientId: AUTH_CLIENT_ID } : {}),
      dataPath: AUTH_DATA_PATH,
    }),
    puppeteer: {
      headless: true,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
      ],
    },
  });
  const isActiveClient = () =>
    client === whatsappClient && instanceId === activeClientInstanceId;

  client.on("qr", async (qr) => {
    if (!isActiveClient()) return;

    isReady = false;
    connectionState = "awaiting_qr";
    console.log("[WhatsApp] QR Code recebido. Escaneie na interface web para autenticar.");

    try {
      currentQrCodeDataUrl = await QRCode.toDataURL(qr, {
        margin: 1,
        width: 320,
      });
    } catch (error) {
      currentQrCodeDataUrl = null;
      console.error("[WhatsApp] Falha ao gerar imagem do QR Code:", error?.message || error);
    }
  });

  client.on("ready", () => {
    if (!isActiveClient()) return;

    isReady = true;
    connectionState = "ready";
    currentQrCodeDataUrl = null;
    console.log("[WhatsApp] Cliente pronto para envio.");
  });

  client.on("authenticated", () => {
    if (!isActiveClient()) return;

    connectionState = "authenticated";
    console.log("[WhatsApp] Sessao autenticada com sucesso.");
  });

  client.on("auth_failure", (msg) => {
    if (!isActiveClient()) return;

    isReady = false;
    connectionState = "auth_failure";
    currentQrCodeDataUrl = null;
    console.error("[WhatsApp] Falha na autenticacao:", msg);
  });

  client.on("disconnected", async (reason) => {
    if (!isActiveClient()) return;

    isReady = false;
    connectionState = "disconnected";
    currentQrCodeDataUrl = null;
    console.error("[WhatsApp] Cliente desconectado:", reason);
    if (!initInProgress) {
      await initializeWhatsApp();
    }
  });

  return client;
}

async function initializeWhatsApp() {
  if (initInProgress) return;
  initInProgress = true;
  isReady = false;
  connectionState = "initializing";
  currentQrCodeDataUrl = null;

  for (let attempt = 1; attempt <= MAX_INIT_RETRIES; attempt += 1) {
    try {
      if (whatsappClient) {
        try {
          whatsappClient.removeAllListeners();
          await whatsappClient.destroy();
        } catch (_error) {
          // Ignora erro de destroy para permitir reinicializacao limpa
        }
      }

      const instanceId = activeClientInstanceId + 1;
      const nextClient = createWhatsAppClient(instanceId);
      activeClientInstanceId = instanceId;
      whatsappClient = nextClient;
      await whatsappClient.initialize();
      initInProgress = false;
      return;
    } catch (error) {
      const msg = error?.message || String(error);
      console.error(`[WhatsApp] Falha ao inicializar (tentativa ${attempt}/${MAX_INIT_RETRIES}):`, msg);
      const recovered = await tryRecoverFromSessionLock(msg);

      if (recovered && attempt < MAX_INIT_RETRIES) {
        console.warn("[WhatsApp] Sessao destravada. Nova tentativa de inicializacao...");
        continue;
      }

      if (attempt < MAX_INIT_RETRIES) {
        await sleep(INIT_RETRY_DELAY_MS);
      }
    }
  }

  initInProgress = false;
  connectionState = "error";
  console.error("[WhatsApp] Nao foi possivel inicializar apos multiplas tentativas.");
}

process.on("unhandledRejection", async (reason) => {
  const msg = reason?.message || String(reason);
  console.error("[Process] UnhandledRejection:", msg);

  if (msg.includes("Execution context was destroyed")) {
    console.warn("[WhatsApp] Detectado erro de contexto destruido. Reinicializando cliente...");
    await initializeWhatsApp();
  }

  // Erro transiente comum durante troca de frame/pagina do WhatsApp Web.
  if (msg.includes("Attempted to use detached Frame") || msg.includes("Target closed")) {
    console.warn("[Process] Erro transiente de frame alvo/fechado detectado. Cliente sera mantido ativo.");
  }
});

initializeWhatsApp();

app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.get("/whatsapp/status", (_req, res) => {
  return res.json({
    isReady,
    initInProgress,
    state: connectionState,
    qrCodeDataUrl: currentQrCodeDataUrl,
  });
});

app.post("/enviar", async (req, res) => {
  const { mensagem, contatos } = req.body || {};

  if (!isReady || !whatsappClient) {
    return res.status(503).json({
      erro: "WhatsApp ainda nao esta pronto. Aguarde o status 'Cliente pronto para envio'.",
    });
  }

  if (typeof mensagem !== "string" || !Array.isArray(contatos)) {
    return res.status(400).json({
      erro: "Payload invalido. Use: { mensagem: string, contatos: [{ nome, numero }] }",
    });
  }

  if (contatos.length === 0) {
    return res.status(400).json({ erro: "A lista de contatos nao pode estar vazia." });
  }

  const resultados = [];

  for (let i = 0; i < contatos.length; i += 1) {
    const contato = contatos[i];
    const nome = (contato?.nome || "").toString().trim();
    const numeroLimpo = normalizeBrazilNumber(contato?.numero || "");

    if (!numeroLimpo) {
      const msgErro = `Contato ${nome || `#${i + 1}`} sem numero valido.`;
      console.error("[Envio] " + msgErro);
      resultados.push({
        nome,
        numero: contato?.numero || "",
        sucesso: false,
        erro: msgErro,
      });
      continue;
    }

    const textoPersonalizado = mensagem.replace(/\{\{nome\}\}/g, nome || "cliente");

    try {
      const chatId = await resolveChatId(whatsappClient, numeroLimpo);

      if (!chatId) {
        throw new Error("Numero nao encontrado no WhatsApp.");
      }

      console.log(`[Envio] (${i + 1}/${contatos.length}) Enviando para ${nome || "Sem Nome"} - ${chatId}`);

      try {
        await whatsappClient.sendMessage(chatId, textoPersonalizado);
      } catch (firstError) {
        const firstMsg = firstError?.message || "";
        // Fallback adicional para casos especificos de resolucao LID
        if (firstMsg.includes("No LID for user")) {
          const altId = `${numeroLimpo}@s.whatsapp.net`;
          console.warn(`[Envio] Fallback para ${altId} apos erro LID.`);
          await whatsappClient.sendMessage(altId, textoPersonalizado);
        } else {
          throw firstError;
        }
      }

      resultados.push({
        nome,
        numero: numeroLimpo,
        sucesso: true,
      });
    } catch (error) {
      console.error(`[Envio] Erro ao enviar para ${nome || numeroLimpo}:`, error?.message || error);
      resultados.push({
        nome,
        numero: numeroLimpo,
        sucesso: false,
        erro: error?.message || "Erro desconhecido ao enviar mensagem.",
      });
    }

    if (i < contatos.length - 1) {
      const delay = randomDelayMs(5, 10);
      console.log(`[Envio] Aguardando ${Math.round(delay / 1000)}s antes do proximo contato.`);
      await sleep(delay);
    }
  }

  return res.json({
    total: contatos.length,
    sucesso: resultados.filter((r) => r.sucesso).length,
    falhas: resultados.filter((r) => !r.sucesso).length,
    resultados,
  });
});

app.listen(PORT, () => {
  console.log(`Servidor ativo em http://localhost:${PORT}`);
});
