const fs = require("fs");
const os = require("os");
const path = require("path");

function required(name, value) {
  if (!value || !String(value).trim()) {
    throw new Error(`Missing required env var: ${name}`);
  }
  return String(value).trim();
}

function parseIntEnv(name, fallback) {
  const raw = process.env[name];
  if (!raw) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed)) {
    throw new Error(`Invalid integer env var: ${name}=${raw}`);
  }
  return parsed;
}

function parseCsv(raw) {
  return String(raw || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseBooleanEnv(name, fallback) {
  const raw = (process.env[name] || "").trim().toLowerCase();
  if (!raw) {
    return fallback;
  }
  if (["1", "true", "yes", "on"].includes(raw)) {
    return true;
  }
  if (["0", "false", "no", "off"].includes(raw)) {
    return false;
  }
  throw new Error(`Invalid boolean env var: ${name}=${process.env[name]}`);
}

function loadBridgeLocalConfig() {
  const configuredPath = (process.env.BRIDGE_CONFIG_PATH || "").trim();
  const filePath = configuredPath
    ? path.resolve(configuredPath)
    : path.join(__dirname, "..", "bridge.config.json");

  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      return parsed;
    }
    return {};
  } catch {
    return {};
  }
}

function pickString(...values) {
  for (const value of values) {
    const text = String(value || "").trim();
    if (text) {
      return text;
    }
  }
  return "";
}

function resolveOpencodeCliPath(env = process.env, platform = process.platform, exists = fs.existsSync) {
  const configured = String(env.OPENCODE_BIN || "").trim();
  if (configured) {
    return configured;
  }

  if (platform === "win32") {
    const appData = String(env.APPDATA || "").trim();
    if (appData) {
      const npmCmd = path.join(appData, "npm", "opencode.cmd");
      if (exists(npmCmd)) {
        return npmCmd;
      }
    }
    return "opencode.cmd";
  }

  return "opencode";
}

function buildOpencodeSpawnSpec(cliPath, args = [], platform = process.platform) {
  const command = String(cliPath || "").trim();
  const cleanArgs = Array.isArray(args) ? args.map((item) => String(item)) : [];

  if (platform === "win32" && /\.(cmd|bat)$/i.test(command)) {
    return {
      command,
      args: cleanArgs,
      options: { shell: true }
    };
  }

  return {
    command,
    args: cleanArgs,
    options: {}
  };
}

function loadConfig() {
  const fileConfig = loadBridgeLocalConfig();

  const allowedUserIds = parseCsv(required("ALLOWED_DISCORD_USER_IDS", process.env.ALLOWED_DISCORD_USER_IDS || "*"));
  const allowedChannelIds = parseCsv(required("ALLOWED_DISCORD_CHANNEL_IDS", process.env.ALLOWED_DISCORD_CHANNEL_IDS || "*"));

  const notifyChannelsRaw = (process.env.DISCORD_NOTIFY_CHANNEL_IDS || process.env.DISCORD_NOTIFY_CHANNEL_ID || "").trim();
  const notifyChannelIds = parseCsv(notifyChannelsRaw);
  const notifyChannelName = (process.env.DISCORD_NOTIFY_CHANNEL_NAME || "general").trim();

  const controlChannelId = (process.env.DISCORD_CONTROL_CHANNEL_ID || "").trim();
  const controlChannelName = (process.env.DISCORD_CONTROL_CHANNEL_NAME || "general").trim();
  const controlSessionId = (process.env.DISCORD_CONTROL_SESSION_ID || "").trim();
  const machineName = pickString(process.env.DISCORD_MACHINE_NAME, fileConfig.machineName, os.hostname());
  const notifyUserId = pickString(process.env.DISCORD_NOTIFY_USER_ID, fileConfig.notifyUserId);

  const defaultBridgeDir = path.join(__dirname, "..");
  const defaultWorkspaceDir = path.join(__dirname, "..", "..", "..");
  const bridgeDir = pickString(process.env.BRIDGE_DIR, fileConfig.bridgeDir, defaultBridgeDir);
  const workspaceDir = pickString(process.env.WORKSPACE_DIR, fileConfig.workspaceDir, defaultWorkspaceDir);

  return {
    discordToken: required("DISCORD_BOT_TOKEN", process.env.DISCORD_BOT_TOKEN),
    discordApplicationId: required("DISCORD_APPLICATION_ID", process.env.DISCORD_APPLICATION_ID),
    discordGuildId: (process.env.DISCORD_GUILD_ID || "").trim(),
    notifyChannelIds,
    notifyChannelName,
    controlChannelId,
    controlChannelName,
    controlSessionId,
    machineName,
    notifyUserId,
    bridgeDir,
    workspaceDir,
    opencodeCliPath: resolveOpencodeCliPath(),
    enableNaturalChat: parseBooleanEnv("DISCORD_ENABLE_NATURAL_CHAT", false),
    opencodeBaseUrl: (process.env.OPENCODE_BASE_URL || "http://127.0.0.1:4096").replace(/\/$/, ""),
    opencodeBasicUser: process.env.OPENCODE_BASIC_USER || "",
    opencodePassword: process.env.OPENCODE_SERVER_PASSWORD || "",
    allowAllUsers: allowedUserIds.includes("*"),
    allowAllChannels: allowedChannelIds.includes("*"),
    allowedUserIds,
    allowedChannelIds,
    maxSessionsList: parseIntEnv("MAX_SESSIONS_LIST", 12),
    defaultTailCount: parseIntEnv("DEFAULT_TAIL_COUNT", 1),
    commandCooldownMs: parseIntEnv("COMMAND_COOLDOWN_MS", 500),
    askFollowupTimeoutMs: parseIntEnv("ASK_FOLLOWUP_TIMEOUT_MS", 180000),
    eventReconnectBaseMs: parseIntEnv("EVENT_RECONNECT_BASE_MS", 1000),
    eventReconnectMaxMs: parseIntEnv("EVENT_RECONNECT_MAX_MS", 15000)
  };
}

module.exports = {
  loadConfig,
  resolveOpencodeCliPath,
  buildOpencodeSpawnSpec
};
