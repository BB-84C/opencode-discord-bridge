require("dotenv").config();

const fs = require("fs/promises");
const path = require("path");
const { spawn } = require("child_process");

const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  ModalBuilder,
  Events,
  GatewayIntentBits,
  PermissionFlagsBits,
  REST,
  Routes,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle
} = require("discord.js");

const { loadConfig } = require("./config");
const { ChannelStateStore } = require("./state");
const { OpencodeApi } = require("./opencode-api");
const { commandBuilders, handleSlashCommand, compact, statusToText } = require("./commands");

const BRIDGE_TOOL_PREFIX = "[[bridge_tool]]";
const SESSION_TOPIC_PREFIX = "OpenCode session:";
const CONTROL_CHANNEL_LABEL = "# Control Center";
const CONTROL_CATEGORY_NAME = "CONTROL CENTER";
const MAX_DISCORD_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_DISCORD_IMAGES_PER_MESSAGE = 4;
const CURSOR_MARKER_PREFIX = "[[oc_cursor:";
const PERM_BUTTON_PREFIX = "perm:";
const QUESTION_SELECT_PREFIX = "qsel:";
const QUESTION_REJECT_PREFIX = "qrej:";
const QUESTION_CUSTOM_PREFIX = "qcus:";
const QUESTION_MULTI_PREFIX = "qmul:";
const QUESTION_MULTI_SELECT_PREFIX = "qmsel:";
const QUESTION_MULTI_SUBMIT_PREFIX = "qmsub:";
const QUESTION_MULTI_CUSTOM_MODAL_PREFIX = "qmcm:";
const QUESTION_MODAL_PREFIX = "qmod:";
const QUESTION_MODAL_INPUT_ID = "answer";
const QUESTION_CUSTOM_OPTION_VALUE = "__custom__";
const ROLE_PERMISSION_POLICY_FILE = path.join(__dirname, "..", "ROLE_PERMISSION_POLICY.md");

function ts() {
  return new Date().toISOString();
}

function logInfo(message) {
  console.log(`[${ts()}] ${message}`);
}

function logWarn(message) {
  console.warn(`[${ts()}] ${message}`);
}

function logError(message, error) {
  if (error) {
    console.error(`[${ts()}] ${message}`, error);
  } else {
    console.error(`[${ts()}] ${message}`);
  }
}

function splitMessage(text, maxLen = 1900) {
  const normalized = String(text || "").trim();
  if (!normalized) {
    return ["(empty)"];
  }
  if (normalized.length <= maxLen) {
    return [normalized];
  }

  const chunks = [];
  let cursor = 0;
  while (cursor < normalized.length) {
    let end = Math.min(cursor + maxLen, normalized.length);
    if (end < normalized.length) {
      const newline = normalized.lastIndexOf("\n", end);
      if (newline > cursor + 200) {
        end = newline;
      }
    }
    chunks.push(normalized.slice(cursor, end).trim());
    cursor = end;
  }
  return chunks.filter(Boolean);
}

function withNotifyMention(text, notifyUserId) {
  const body = String(text || "").trim();
  const mentionId = String(notifyUserId || "").trim();
  if (!mentionId) {
    return body || "(empty)";
  }
  if (!body) {
    return `<@${mentionId}>`;
  }
  return `<@${mentionId}>\n${body}`;
}

async function getRolePermissionPolicy(cache, forceReload) {
  const now = Date.now();
  const force = forceReload === true;
  if (!force && cache.loadedAt && now - cache.loadedAt < 1200) {
    return cache.text;
  }

  cache.loadedAt = now;

  try {
    const stat = await fs.stat(ROLE_PERMISSION_POLICY_FILE);
    if (!force && cache.mtimeMs === Number(stat.mtimeMs || 0) && cache.text) {
      return cache.text;
    }

    const text = String(await fs.readFile(ROLE_PERMISSION_POLICY_FILE, "utf8") || "").trim();
    cache.text = text;
    cache.mtimeMs = Number(stat.mtimeMs || 0);
    return cache.text;
  } catch {
    cache.text = "";
    cache.mtimeMs = 0;
    return "";
  }
}

function parsePolicyRolePriority(policyText) {
  const text = String(policyText || "");
  if (!text) {
    return [];
  }

  const explicit = text.match(/`([^`]+)`\s*>\s*`([^`]+)`\s*>\s*`([^`]+)`/);
  if (explicit) {
    return [explicit[1], explicit[2], explicit[3]]
      .map((name) => String(name || "").trim())
      .filter(Boolean);
  }

  const fromProfiles = [...text.matchAll(/^-\s*`([^`]+)`\s*$/gm)]
    .map((match) => String(match[1] || "").trim())
    .filter(Boolean);
  return fromProfiles;
}

function derivePolicyProfile(policyText, roleNames) {
  const names = new Set((Array.isArray(roleNames) ? roleNames : []).map((name) => String(name || "").trim().toLowerCase()));
  if (names.size === 0) {
    return "unmatched";
  }

  const priority = parsePolicyRolePriority(policyText)
    .map((name) => String(name || "").trim())
    .filter(Boolean);

  for (const role of priority) {
    if (names.has(role.toLowerCase())) {
      return role;
    }
  }

  const first = [...names][0] || "";
  return first || "unmatched";
}

function formatCursorMarker(sessionId, stopMessageId) {
  if (!sessionId || !stopMessageId) {
    return "";
  }
  return `||${CURSOR_MARKER_PREFIX}${sessionId}:${stopMessageId}]]||`;
}

function appendCursorMarker(text, sessionId, stopMessageId) {
  const marker = formatCursorMarker(sessionId, stopMessageId);
  if (!marker) {
    return text;
  }
  const body = String(text || "").trim();
  if (!body) {
    return marker;
  }
  return `${body}\n${marker}`;
}

function parseCursorMarkerFromText(text, sessionId) {
  const source = String(text || "");
  const escapedSession = String(sessionId || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!escapedSession) {
    return "";
  }
  const re = new RegExp(`\\[\\[oc_cursor:${escapedSession}:([^\\]]+)\\]\\]`, "g");
  let match = null;
  let last = "";
  while ((match = re.exec(source)) !== null) {
    last = String(match[1] || "").trim();
  }
  return last;
}

function inferImageMime(attachment) {
  const mime = String(attachment?.contentType || "").toLowerCase();
  if (mime.startsWith("image/")) {
    return mime;
  }

  const name = String(attachment?.name || "").toLowerCase();
  if (name.endsWith(".png")) return "image/png";
  if (name.endsWith(".jpg") || name.endsWith(".jpeg")) return "image/jpeg";
  if (name.endsWith(".webp")) return "image/webp";
  if (name.endsWith(".gif")) return "image/gif";
  if (name.endsWith(".bmp")) return "image/bmp";
  if (name.endsWith(".avif")) return "image/avif";
  return "";
}

function sanitizeImageFilename(attachment, index, mime) {
  const candidate = String(attachment?.name || "").trim();
  if (candidate) {
    return candidate.slice(0, 180);
  }

  const ext = String(mime || "").replace(/^image\//, "") || "png";
  return `image-${index + 1}.${ext}`;
}

async function buildImagePartsFromMessage(message) {
  const parts = [];
  const skipped = [];
  const attachments = [...(message.attachments?.values() || [])];

  for (const attachment of attachments) {
    if (parts.length >= MAX_DISCORD_IMAGES_PER_MESSAGE) {
      skipped.push(`Skipped extra images (max ${MAX_DISCORD_IMAGES_PER_MESSAGE} per message).`);
      break;
    }

    const mime = inferImageMime(attachment);
    if (!mime) {
      continue;
    }

    if (Number(attachment.size || 0) > MAX_DISCORD_IMAGE_BYTES) {
      skipped.push(
        `Skipped ${attachment.name || "image"}: exceeds ${(MAX_DISCORD_IMAGE_BYTES / (1024 * 1024)).toFixed(0)}MB limit.`
      );
      continue;
    }

    try {
      const response = await fetch(attachment.url);
      if (!response.ok) {
        skipped.push(`Skipped ${attachment.name || "image"}: download failed (${response.status}).`);
        continue;
      }

      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length > MAX_DISCORD_IMAGE_BYTES) {
        skipped.push(
          `Skipped ${attachment.name || "image"}: exceeds ${(MAX_DISCORD_IMAGE_BYTES / (1024 * 1024)).toFixed(0)}MB limit.`
        );
        continue;
      }

      parts.push({
        type: "file",
        mime,
        filename: sanitizeImageFilename(attachment, parts.length, mime),
        url: `data:${mime};base64,${bytes.toString("base64")}`
      });
    } catch (error) {
      skipped.push(`Skipped ${attachment.name || "image"}: ${error.message}`);
    }
  }

  return {
    parts,
    skipped
  };
}

async function resolveRoleNames(guild, member, userId) {
  if (member?.roles?.cache && typeof member.roles.cache.values === "function") {
    return [...member.roles.cache.values()]
      .map((role) => String(role?.name || "").trim())
      .filter((name) => name && name !== "@everyone")
      .sort((a, b) => a.localeCompare(b));
  }

  const roleIds = Array.isArray(member?.roles)
    ? member.roles.map((id) => String(id || "").trim()).filter(Boolean)
    : [];
  if (roleIds.length > 0 && guild) {
    const roles = await guild.roles.fetch().catch(() => null);
    if (roles) {
      return roleIds
        .map((id) => roles.get(id))
        .map((role) => String(role?.name || "").trim())
        .filter((name) => name && name !== "@everyone")
        .sort((a, b) => a.localeCompare(b));
    }
  }

  if (guild && userId) {
    const fetched = await guild.members.fetch(userId).catch(() => null);
    if (fetched?.roles?.cache && typeof fetched.roles.cache.values === "function") {
      return [...fetched.roles.cache.values()]
        .map((role) => String(role?.name || "").trim())
        .filter((name) => name && name !== "@everyone")
        .sort((a, b) => a.localeCompare(b));
    }
  }

  return [];
}

async function buildUserContextTextFromMessage(message, content, imageCount, rolePolicyCache) {
  const username = String(message?.author?.username || "unknown").trim() || "unknown";
  const userId = String(message?.author?.id || "").trim();
  const nickname = String(message?.member?.nickname || "").trim();
  const displayName = String(nickname || message?.member?.displayName || username).trim() || username;
  const roleNames = await resolveRoleNames(message?.guild, message?.member, userId);
  const roleText = roleNames.length > 0 ? roleNames.join(" / ") : "none";
  const policyText = await getRolePermissionPolicy(rolePolicyCache || { loadedAt: 0, mtimeMs: 0, text: "" }, false);
  const profile = derivePolicyProfile(policyText, roleNames);
  const text = String(content || "").trim();
  const messageText = text || (imageCount > 0 ? `(no text; ${imageCount} image attachment(s))` : "(empty)");

  const lines = [
    "[DISCORD_USER_CONTEXT]",
    `display_name: ${displayName}`,
    `role_labels: ${roleText}`,
    `policy_profile: ${profile}`,
    "[/DISCORD_USER_CONTEXT]",
    ""
  ];

  if (policyText) {
    lines.push("[ROLE_PERMISSION_POLICY]");
    lines.push(policyText);
    lines.push("[/ROLE_PERMISSION_POLICY]");
    lines.push("");
  }

  lines.push(
    "",
    "[USER_MESSAGE]",
    messageText,
    "[/USER_MESSAGE]"
  );

  return lines.join("\n");
}

async function buildUserContextTextFromInteraction(interaction, content, rolePolicyCache) {
  const username = String(interaction?.user?.username || "unknown").trim() || "unknown";
  const userId = String(interaction?.user?.id || "").trim();
  const member = interaction?.member || null;
  const nickname = String(member?.nickname || "").trim();
  const displayName = String(nickname || member?.displayName || username).trim() || username;
  const roleNames = await resolveRoleNames(interaction?.guild, member, userId);
  const roleText = roleNames.length > 0 ? roleNames.join(" / ") : "none";
  const policyText = await getRolePermissionPolicy(rolePolicyCache || { loadedAt: 0, mtimeMs: 0, text: "" }, false);
  const profile = derivePolicyProfile(policyText, roleNames);
  const text = String(content || "").trim() || "(empty)";

  const lines = [
    "[DISCORD_USER_CONTEXT]",
    `display_name: ${displayName}`,
    `role_labels: ${roleText}`,
    `policy_profile: ${profile}`,
    "[/DISCORD_USER_CONTEXT]",
    ""
  ];

  if (policyText) {
    lines.push("[ROLE_PERMISSION_POLICY]");
    lines.push(policyText);
    lines.push("[/ROLE_PERMISSION_POLICY]");
    lines.push("");
  }

  lines.push(
    "",
    "[USER_MESSAGE]",
    text,
    "[/USER_MESSAGE]"
  );

  return lines.join("\n");
}

function isGuildTextChannel(channel) {
  return Boolean(channel && channel.type === ChannelType.GuildText);
}

function extractSessionId(payload) {
  if (!payload || typeof payload !== "object") {
    return "";
  }
  if (payload.properties?.sessionID) {
    return payload.properties.sessionID;
  }
  if (payload.properties?.info?.sessionID) {
    return payload.properties.info.sessionID;
  }
  if (payload.properties?.part?.sessionID) {
    return payload.properties.part.sessionID;
  }
  return "";
}

function summarizeAssistantTurn(parts) {
  const thinking = [];
  const tools = [];
  const responses = [];

  for (const part of parts || []) {
    if (!part) {
      continue;
    }
    if (part.type === "reasoning" && part.text) {
      thinking.push(part.text.trim());
      continue;
    }
    if (part.type === "tool") {
      const toolName = part.tool || "tool";
      const status = part?.state?.status || "unknown";
      if (status === "completed") {
        tools.push(`${toolName}: ${compact(part?.state?.title || "completed", 120)}`);
      } else if (status === "error") {
        tools.push(`${toolName}: error (${compact(part?.state?.error || "error", 120)})`);
      } else {
        tools.push(`${toolName}: ${status}`);
      }
      continue;
    }
    if (part.type === "text" && part.text) {
      responses.push(part.text);
    }
  }

  return {
    thinking: thinking.join("\n").trim(),
    tools,
    response: responses.join("\n").trim()
  };
}

function summarizeSubagentPart(part) {
  if (!part || typeof part !== "object") {
    return "";
  }

  if (part.type === "subtask") {
    const agent = String(part.agent || "agent").trim();
    const description = compact(String(part.description || "subtask"), 160);
    const prompt = compact(String(part.prompt || "").trim(), 220);
    if (prompt) {
      return `Subagent ${agent}: ${description} | ${prompt}`;
    }
    return `Subagent ${agent}: ${description}`;
  }

  if (part.type === "agent") {
    const name = String(part.name || "agent").trim();
    const source = compact(String(part?.source?.value || "").trim(), 220);
    if (source) {
      return `Subagent ${name}: ${source}`;
    }
    return `Subagent ${name}`;
  }

  return "";
}

function summarizeToolUpdatePart(part) {
  if (!part || part.type !== "tool") {
    return "";
  }

  const toolName = String(part.tool || "tool").trim();
  const status = String(part?.state?.status || "unknown");

  if (status === "pending") {
    return `Tool ${toolName}: pending`;
  }
  if (status === "running") {
    const title = compact(String(part?.state?.title || "running"), 160);
    return `Tool ${toolName}: ${title}`;
  }
  if (status === "completed") {
    const title = compact(String(part?.state?.title || "completed"), 200);
    return `Tool ${toolName}: ${title}`;
  }
  if (status === "error") {
    const error = compact(String(part?.state?.error || "error"), 200);
    return `Tool ${toolName}: error (${error})`;
  }
  return `Tool ${toolName}: ${status}`;
}

function clearAnnouncedRequest(setObj, requestId) {
  const suffix = `:${requestId}`;
  for (const key of [...setObj]) {
    if (key.endsWith(suffix)) {
      setObj.delete(key);
    }
  }
}

function clearCustomQuestionTokens(tokenMap, requestId) {
  for (const [token, value] of [...tokenMap.entries()]) {
    if (value?.requestId === requestId) {
      tokenMap.delete(token);
    }
  }
}

function buildPermissionPromptText(request) {
  const permission = String(request?.permission || "permission");
  const requestId = String(request?.id || "");
  const patterns = Array.isArray(request?.patterns) ? request.patterns : [];
  const lines = [
    "Action required: permission request",
    `Request: ${requestId}`,
    `Permission: ${permission}`
  ];

  if (patterns.length > 0) {
    lines.push(`Patterns: ${compact(patterns.join(", "), 1000)}`);
  }

  lines.push(`Slash fallback: /perm request_id:${requestId} decision:once|always|reject`);
  return lines.join("\n");
}

function summarizeQuestionForDiscord(question) {
  if (!question || typeof question !== "object") {
    return "question";
  }
  const prompt = compact(String(question.question || "question"), 240);
  const options = Array.isArray(question.options)
    ? question.options.map((opt) => String(opt?.label || "").trim()).filter(Boolean)
    : [];
  const suffix = options.length > 0 ? ` [${compact(options.join(", "), 240)}]` : "";
  return `${prompt}${suffix}`;
}

function canUseInteractiveQuestion(request) {
  const questions = Array.isArray(request?.questions) ? request.questions : [];
  if (questions.length !== 1) {
    return false;
  }
  const q = questions[0] || {};
  if (q.multiple === true) {
    return false;
  }
  const options = Array.isArray(q.options) ? q.options : [];
  if (options.length < 1 || options.length > 25) {
    return false;
  }
  return options.every((opt) => String(opt?.label || "").trim());
}

function buildQuestionPromptText(request) {
  const requestId = String(request?.id || "");
  const questions = Array.isArray(request?.questions) ? request.questions : [];
  const sampleAnswers = questions.length > 1
    ? `[${questions.map(() => '["option"]').join(",")}]`
    : '[["option"]]';
  const lines = [
    "Action required: question request",
    `Request: ${requestId}`,
    ...questions.map((q, idx) => `${idx + 1}. ${summarizeQuestionForDiscord(q)}`),
    questions.length > 1 ? "Interactive: choose from dropdowns (or pick Type custom answer), then click Submit answers." : "",
    `Slash fallback: /question_reply request_id:${requestId} answers_json:${sampleAnswers}`,
    `Dismiss: /question_reject request_id:${requestId}`
  ].filter(Boolean);
  return lines.join("\n");
}

function canUseMultiQuestionMenus(request) {
  const questions = Array.isArray(request?.questions) ? request.questions : [];
  if (questions.length < 2 || questions.length > 4) {
    return false;
  }

  return questions.every((q) => {
    if (!q || typeof q !== "object") {
      return false;
    }
    const prompt = String(q.question || "").trim();
    const options = Array.isArray(q.options) ? q.options : [];
    if (!prompt || options.length < 1 || options.length > 24) {
      return false;
    }
    return options.every((opt) => String(opt?.label || "").trim());
  });
}

function buildDiscordSelectOptions(options, includeCustom) {
  const rows = options.map((opt) => {
    const label = compact(String(opt?.label || ""), 100);
    const value = String(opt?.label || "");
    const description = compact(String(opt?.description || ""), 100);
    if (!description) {
      return { label, value };
    }
    return { label, value, description };
  });

  if (includeCustom) {
    rows.push({
      label: "Type custom answer",
      value: QUESTION_CUSTOM_OPTION_VALUE,
      description: "Enter your own value"
    });
  }

  return rows;
}

function partToTailEntry(part, messageCreated, reverseIndex) {
  const partTime = part?.time?.end || part?.time?.start || messageCreated || 0;
  const created = partTime + reverseIndex / 1000;

  if (part.type === "reasoning" && part.text) {
    return {
      created,
      kind: "think",
      text: part.text.trim()
    };
  }

  if (part.type === "tool") {
    const toolName = part.tool || "tool";
    const status = part?.state?.status || "unknown";
    if (status === "completed") {
      return {
        created,
        kind: "tool",
        text: `${toolName}: ${String(part?.state?.title || "completed")}`
      };
    }
    if (status === "error") {
      return {
        created,
        kind: "tool",
        text: `${toolName}: error (${String(part?.state?.error || "error")})`
      };
    }
    return {
      created,
      kind: "tool",
      text: `${toolName}: ${status}`
    };
  }

  if (part.type === "text" && part.text) {
    return {
      created,
      kind: "response",
      text: part.text.trim()
    };
  }

  if (part.type === "subtask") {
    const agent = part.agent || "agent";
    const description = String(part.description || "subtask");
    const prompt = String(part.prompt || "");
    return {
      created,
      kind: "subagent",
      text: `${agent}: ${description}${prompt ? ` | ${prompt}` : ""}`
    };
  }

  if (part.type === "agent") {
    const name = part.name || "agent";
    const source = String(part?.source?.value || "");
    return {
      created,
      kind: "subagent",
      text: `${name}${source ? ` | ${source}` : ""}`
    };
  }

  return null;
}

function collectLatestAssistantEntries(rows, maxEntries) {
  const entries = [];
  const sortedDesc = [...(rows || [])].sort((a, b) => (b?.info?.time?.created || 0) - (a?.info?.time?.created || 0));

  for (const row of sortedDesc) {
    if (row?.info?.role !== "assistant") {
      continue;
    }
    const messageCreated = row?.info?.time?.created || 0;
    const parts = row.parts || [];
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      const reverseIndex = parts.length - i;
      const entry = partToTailEntry(parts[i], messageCreated, reverseIndex);
      if (!entry) {
        continue;
      }
      entries.push(entry);
      if (entries.length >= maxEntries) {
        return entries;
      }
    }
  }

  return entries;
}

function collectAllAssistantEntries(rows, options = {}) {
  const afterMessageId = String(options.afterMessageId || "").trim();
  let seenCutoff = !afterMessageId;

  const entries = [];
  const sortedAsc = [...(rows || [])].sort((a, b) => (a?.info?.time?.created || 0) - (b?.info?.time?.created || 0));

  for (const row of sortedAsc) {
    if (row?.info?.role !== "assistant") {
      continue;
    }
    const messageId = String(row?.info?.id || "");
    if (!seenCutoff) {
      if (messageId === afterMessageId) {
        seenCutoff = true;
      }
      continue;
    }

    const messageCreated = row?.info?.time?.created || 0;
    const parts = row.parts || [];
    for (let i = 0; i < parts.length; i += 1) {
      const entry = partToTailEntry(parts[i], messageCreated, i + 1);
      if (!entry) {
        continue;
      }
      entries.push(entry);
    }
  }

  return entries;
}

function collectAssistantTurnByParent(messages, stopMessageId) {
  const byId = new Map();
  for (const row of messages || []) {
    const id = row?.info?.id || row?.id;
    if (id) {
      byId.set(id, row);
    }
  }

  const stopMessage = byId.get(stopMessageId);
  if (!stopMessage) {
    return [];
  }

  const stopInfo = stopMessage.info || {};
  const parentId = stopInfo.parentID;
  const stopCreated = stopInfo?.time?.created || 0;

  if (!parentId) {
    return [stopMessage];
  }

  const siblings = (messages || [])
    .filter((row) => {
      const info = row?.info || {};
      return (
        info.role === "assistant" &&
        info.parentID === parentId &&
        (info?.time?.created || 0) <= stopCreated
      );
    })
    .sort((a, b) => (a?.info?.time?.created || 0) - (b?.info?.time?.created || 0));

  if (siblings.length > 0) {
    return siblings;
  }
  return [stopMessage];
}

function parseSessionIndexRef(raw) {
  if (!raw) {
    return null;
  }
  const bracketMatch = raw.match(/^\[(\d+)\]$/);
  if (bracketMatch) {
    return Number.parseInt(bracketMatch[1], 10);
  }
  if (/^\d+$/.test(raw)) {
    return Number.parseInt(raw, 10);
  }
  return null;
}

function resolveSessionReference(rawRef, lastListedSessionIds) {
  if (!rawRef) {
    return { sessionId: "", error: "missing" };
  }

  const indexRef = parseSessionIndexRef(rawRef);
  if (indexRef !== null) {
    const index = indexRef - 1;
    const mapped = (lastListedSessionIds || [])[index] || "";
    if (!mapped) {
      return { sessionId: "", error: "index_not_found" };
    }
    return { sessionId: mapped, error: "" };
  }

  return { sessionId: rawRef.trim(), error: "" };
}

function formatTimestamp(epochMs) {
  if (!epochMs) {
    return "-";
  }
  return new Date(epochMs).toLocaleString();
}

function slugifySessionChannelName(title, sessionId) {
  const cleaned = String(title || "session")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\x00-\x7F]/g, "")
    .replace(/[^a-z0-9\s-]/g, " ")
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");

  const suffix = String(sessionId || "sess").slice(-4).toLowerCase();
  const safeSuffix = suffix || "sess";
  const maxBaseLength = Math.max(1, 100 - safeSuffix.length - 1);
  const base = (cleaned || "session").slice(0, maxBaseLength).replace(/-+$/g, "");
  return `${base}-${safeSuffix}`;
}

function slugifyCategoryFragment(input) {
  return String(input || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\x00-\x7F]/g, "")
    .replace(/[^a-z0-9\s-]/g, " ")
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function categoryNameFromDirectory(directory, machineName) {
  const dir = String(directory || "").trim();
  const machine = String(machineName || "Machine").trim() || "Machine";
  const driveMatch = dir.match(/^([A-Za-z]):[\\/]/);
  const drive = driveMatch ? driveMatch[1].toUpperCase() : "ROOT";
  const parts = dir.split(/[\\/]+/).filter(Boolean);
  const leaf = parts.length > 0 ? parts[parts.length - 1] : "session";
  const slug = slugifyCategoryFragment(leaf) || "session";
  return `[${machine} - ${drive}] ${slug}`;
}

function extractManagedSessionFromTopic(topic) {
  const text = String(topic || "");
  const escapedPrefix = SESSION_TOPIC_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = text.match(new RegExp(`${escapedPrefix}\\s*([A-Za-z0-9_\\-]+)`, "i"));
  if (!match) {
    return "";
  }
  return match[1] || "";
}

function buildControlSystemPrompt() {
  return [
    "You are the Discord control agent for OpenCode sessions.",
    "When you need bridge actions, emit one line per action in this exact format:",
    `${BRIDGE_TOOL_PREFIX} {\"tool\":\"list_sessions\",\"mode\":\"all\",\"limit\":12}`,
    "Supported tool payloads:",
    `- ${BRIDGE_TOOL_PREFIX} {\"tool\":\"list_sessions\",\"mode\":\"all|running|hot\",\"limit\":1-30,\"minutes\":1-240}`,
    `- ${BRIDGE_TOOL_PREFIX} {\"tool\":\"launch_session\",\"session\":\"ses_xxx or [n]\"}`,
    `- ${BRIDGE_TOOL_PREFIX} {\"tool\":\"use_session\",\"session\":\"ses_xxx or [n]\"}`,
    `- ${BRIDGE_TOOL_PREFIX} {\"tool\":\"status\",\"session\":\"optional\"}`,
    `- ${BRIDGE_TOOL_PREFIX} {\"tool\":\"watch\",\"mode\":\"on|off\",\"session\":\"optional\"}`,
    `- ${BRIDGE_TOOL_PREFIX} {\"tool\":\"interrupt\",\"session\":\"optional\"}`,
    `- ${BRIDGE_TOOL_PREFIX} {\"tool\":\"ask\",\"session\":\"optional\",\"prompt\":\"text\"}`,
    `- ${BRIDGE_TOOL_PREFIX} {\"tool\":\"tail\",\"session\":\"optional\",\"count\":1-20}`,
    `- ${BRIDGE_TOOL_PREFIX} {\"tool\":\"help\"}`,
    "If no bridge action is needed, reply normally.",
    "Keep responses concise."
  ].join("\n");
}

function buildControlHelpText() {
  return [
    "OpenCode control bridge tools:",
    "- list_sessions mode:all|running|hot limit:1-30 minutes:1-240",
    "- launch_session session:<id|[n]>",
    "- use_session session:<id|[n]>",
    "- status session:<optional>",
    "- watch mode:on|off session:<optional>",
    "- interrupt session:<optional>",
    "- ask prompt:<text> session:<optional>",
    "- tail count:1-20 session:<optional>",
    "Notes: session defaults to selected session for status/watch/interrupt/ask/tail."
  ].join("\n");
}

function extractBridgeToolCalls(text) {
  const lines = String(text || "").split(/\r?\n/);
  const cleanLines = [];
  const calls = [];
  const parseErrors = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith(BRIDGE_TOOL_PREFIX)) {
      cleanLines.push(line);
      continue;
    }
    const payloadText = trimmed.slice(BRIDGE_TOOL_PREFIX.length).trim();
    if (!payloadText) {
      parseErrors.push("Tool line is missing JSON payload.");
      continue;
    }
    try {
      const parsed = JSON.parse(payloadText);
      if (!parsed || typeof parsed !== "object") {
        parseErrors.push("Tool payload must be a JSON object.");
        continue;
      }
      if (!parsed.tool || typeof parsed.tool !== "string") {
        parseErrors.push("Tool payload must include string field 'tool'.");
        continue;
      }
      calls.push(parsed);
    } catch (error) {
      parseErrors.push(`Invalid tool JSON: ${error.message}`);
    }
  }

  return {
    cleanText: cleanLines.join("\n").trim(),
    calls,
    parseErrors
  };
}

function detectDirectControlTool(text) {
  const input = String(text || "").trim();
  if (!input) {
    return null;
  }

  const listMatch = input.match(/^(?:list|show)\s+sessions(?:\s+(all|running|hot))?(?:\s+(\d+))?$/i);
  if (listMatch) {
    const mode = (listMatch[1] || "all").toLowerCase();
    const maybeNumber = listMatch[2] ? Number.parseInt(listMatch[2], 10) : undefined;
    if (mode === "hot") {
      return {
        tool: "list_sessions",
        mode,
        minutes: Number.isFinite(maybeNumber) ? maybeNumber : undefined
      };
    }
    return {
      tool: "list_sessions",
      mode,
      limit: Number.isFinite(maybeNumber) ? maybeNumber : undefined
    };
  }

  const launchMatch = input.match(/^(?:launch|open|start)\s+session\s+(.+)$/i);
  if (launchMatch) {
    return {
      tool: "launch_session",
      session: launchMatch[1].trim()
    };
  }

  const useMatch = input.match(/^(?:use|select)\s+session\s+(.+)$/i);
  if (useMatch) {
    return {
      tool: "use_session",
      session: useMatch[1].trim()
    };
  }

  if (/^(?:status|session\s+status)$/i.test(input)) {
    return {
      tool: "status"
    };
  }

  const watchMatch = input.match(/^watch\s+(on|off)$/i);
  if (watchMatch) {
    return {
      tool: "watch",
      mode: watchMatch[1].toLowerCase()
    };
  }

  if (/^(?:interrupt|abort)\s*(?:session)?$/i.test(input)) {
    return {
      tool: "interrupt"
    };
  }

  const askMatch = input.match(/^ask\s+(.+)$/i);
  if (askMatch) {
    return {
      tool: "ask",
      prompt: askMatch[1].trim()
    };
  }

  const tailMatch = input.match(/^tail(?:\s+session\s+(.+?))?(?:\s+(?:count\s+)?(\d+))?$/i);
  if (tailMatch) {
    return {
      tool: "tail",
      session: tailMatch[1] ? tailMatch[1].trim() : undefined,
      count: tailMatch[2] ? Number.parseInt(tailMatch[2], 10) : undefined
    };
  }

  if (/^(?:help|commands)$/i.test(input)) {
    return {
      tool: "help"
    };
  }

  return null;
}

function getRouteSessionId(channelId, state, controlChannelId, controlSessionId, managedSessionByChannelId) {
  if (controlChannelId && channelId === controlChannelId && controlSessionId) {
    return controlSessionId;
  }
  const managed = managedSessionByChannelId.get(channelId) || "";
  if (managed) {
    return managed;
  }
  return state.selectedSessionId || "";
}

function isAllowedUser(config, userId) {
  if (config.allowAllUsers) {
    return true;
  }
  return config.allowedUserIds.includes(userId);
}

function isAllowedInteraction(config, interaction, controlChannelId) {
  if (!isAllowedUser(config, interaction.user.id)) {
    return false;
  }
  if (controlChannelId && interaction.channelId !== controlChannelId) {
    return false;
  }
  if (config.allowAllChannels) {
    return true;
  }
  return config.allowedChannelIds.includes(interaction.channelId);
}

function isAllowedMessage(config, message, controlChannelId, managedSessionByChannelId) {
  if (!isAllowedUser(config, message.author.id)) {
    return false;
  }

  if (controlChannelId && message.channelId === controlChannelId) {
    return true;
  }
  if (managedSessionByChannelId.has(message.channelId)) {
    return true;
  }

  if (config.allowAllChannels) {
    return true;
  }
  return config.allowedChannelIds.includes(message.channelId);
}

async function registerCommands(config) {
  const rest = new REST({ version: "10" }).setToken(config.discordToken);
  const body = commandBuilders().map((builder) => builder.toJSON());

  if (config.discordGuildId) {
    await rest.put(
      Routes.applicationGuildCommands(config.discordApplicationId, config.discordGuildId),
      { body }
    );
    logInfo(`Registered ${body.length} guild commands on ${config.discordGuildId}.`);
    return;
  }

  await rest.put(
    Routes.applicationCommands(config.discordApplicationId),
    { body }
  );
  logInfo(`Registered ${body.length} global commands.`);
}

async function loadRuntimeState(filePath) {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      return parsed;
    }
    return {};
  } catch {
    return {};
  }
}

async function saveRuntimeState(filePath, payload) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(payload, null, 2), "utf8");
}

async function main() {
  const config = loadConfig();
  const stateStore = new ChannelStateStore();
  const api = new OpencodeApi(config);

  const managedSessionByChannelId = new Map();
  const managedChannelBySessionId = new Map();

  const runtimeStatePath = path.join(__dirname, "..", ".run", "runtime-state.json");
  const runtimeState = await loadRuntimeState(runtimeStatePath);
  const rolePolicyCache = {
    loadedAt: 0,
    mtimeMs: 0,
    text: ""
  };
  const runtimeCursorByChannelSession =
    (runtimeState && typeof runtimeState.lastDeliveredStopMessageIdByChannelSession === "object"
      ? runtimeState.lastDeliveredStopMessageIdByChannelSession
      : {}) || {};

  let controlChannelId = String(config.controlChannelId || runtimeState.controlChannelId || "").trim();
  let controlSessionId = String(config.controlSessionId || runtimeState.controlSessionId || "").trim();
  const bootstrapScriptPath = path.join(__dirname, "..", "bootstrap.ps1");

  const sendQueueByChannel = new Map();
  const enqueueChannelPayload = (channel, payload) => {
    const channelId = channel.id;
    const current = sendQueueByChannel.get(channelId) || Promise.resolve();
    const next = current
      .then(async () => {
        if (typeof payload === "string") {
          for (const chunk of splitMessage(payload)) {
            await channel.send(chunk);
          }
          return;
        }

        await channel.send(payload);
      })
      .catch((error) => {
        logError(`Failed to send message in ${channelId}: ${error.message}`);
      });
    sendQueueByChannel.set(channelId, next);
    return next;
  };

  const enqueueChannelMessage = (channel, text) => enqueueChannelPayload(channel, text);

  const scheduleStopAll = () => {
    const child = spawn(
      "powershell",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", bootstrapScriptPath, "stopall"],
      {
        detached: true,
        windowsHide: true,
        stdio: "ignore"
      }
    );
    child.unref();
  };

  const getMissingBotPermissions = (channel) => {
    const botMember = channel.guild.members.me;
    const perms = channel.permissionsFor(botMember);
    if (!botMember || !perms) {
      return ["ManageChannels", "ManageRoles"];
    }
    const missing = [];
    if (!perms.has(PermissionFlagsBits.ManageChannels)) {
      missing.push("ManageChannels");
    }
    if (!perms.has(PermissionFlagsBits.ManageRoles)) {
      missing.push("ManageRoles");
    }
    return missing;
  };

  const ensureCategory = async (guild, name) => {
    const channels = await guild.channels.fetch();
    for (const channel of channels.values()) {
      if (!channel || channel.type !== ChannelType.GuildCategory) {
        continue;
      }
      if (channel.name === name) {
        return channel;
      }
    }
    return guild.channels.create({
      name,
      type: ChannelType.GuildCategory
    });
  };

  const ensureControlChannelCategory = async (controlChannel) => {
    const missing = getMissingBotPermissions(controlChannel);
    if (missing.includes("ManageChannels")) {
      return {
        moved: false,
        warning: `Missing Discord permissions for category management: ${missing.join(", ")}`
      };
    }

    if (missing.includes("ManageRoles")) {
      logWarn("Missing Discord permission: ManageRoles (category mapping still enabled).");
    }

    const category = await ensureCategory(controlChannel.guild, CONTROL_CATEGORY_NAME);
    if (controlChannel.parentId === category.id) {
      return { moved: false, warning: "" };
    }
    await controlChannel.setParent(category.id, { lockPermissions: false });
    return { moved: true, warning: "" };
  };

  const ensureSessionDirectoryCategory = async (controlChannel, directory) => {
    const missing = getMissingBotPermissions(controlChannel);
    if (missing.includes("ManageChannels")) {
      return {
        categoryId: controlChannel.parentId || undefined,
        warning: `Missing Discord permissions for category management: ${missing.join(", ")}`
      };
    }
    if (missing.includes("ManageRoles")) {
      logWarn("Missing Discord permission: ManageRoles (category mapping still enabled).");
    }
    const name = categoryNameFromDirectory(directory, config.machineName || "Machine");
    const category = await ensureCategory(controlChannel.guild, name);
    return { categoryId: category.id, warning: "" };
  };

  let client;

  const toolStatusByChannelSessionPart = new Map();
  const subagentDeliveredByChannelSessionPart = new Set();
  const partTypeBySessionPart = new Map();
  const reasoningBufferByChannelSession = new Map();
  const reasoningTimerByChannelSession = new Map();
  const sessionActivityAtBySession = new Map();
  const pendingFinalByChannelSession = new Map();
  const pendingFinalTimerByChannelSession = new Map();
  const pendingFinalCountBySession = new Map();
  const streamingCleanupTimerBySession = new Map();
  const pendingPermissionByRequestId = new Map();
  const pendingQuestionByRequestId = new Map();
  const multiQuestionDraftByRequestId = new Map();
  const multiQuestionCustomByToken = new Map();
  const announcedPermissionByChannelRequest = new Set();
  const announcedQuestionByChannelRequest = new Set();

  const forEachWatchedChannel = async (sessionId, callback) => {
    for (const [channelId, state] of stateStore.entries()) {
      const routedSessionId = getRouteSessionId(
        channelId,
        state,
        controlChannelId,
        controlSessionId,
        managedSessionByChannelId
      );
      const forceWatch = Boolean(controlChannelId && channelId === controlChannelId && controlSessionId);
      const watchEnabled = forceWatch || state.watchEnabled;
      if (!watchEnabled || routedSessionId !== sessionId) {
        continue;
      }
      await callback(channelId, state);
    }
  };

  const flushReasoningBuffer = async (channelId, sessionId) => {
    const key = `${channelId}:${sessionId}`;
    const timer = reasoningTimerByChannelSession.get(key);
    if (timer) {
      clearTimeout(timer);
      reasoningTimerByChannelSession.delete(key);
    }

    const buffered = reasoningBufferByChannelSession.get(key) || "";
    reasoningBufferByChannelSession.delete(key);

    const text = buffered.trim();
    if (!text) {
      return;
    }

    const channel = await client.channels.fetch(channelId).catch(() => null);
    if (channel && channel.isTextBased()) {
      await enqueueChannelMessage(channel, `Thinking: ${compact(text, 1600)}`);
    }
  };

  const queueReasoningDelta = (channelId, sessionId, delta) => {
    const text = String(delta || "");
    if (!text) {
      return;
    }

    const key = `${channelId}:${sessionId}`;
    const next = `${reasoningBufferByChannelSession.get(key) || ""}${text}`;
    reasoningBufferByChannelSession.set(key, next);

    if (next.length >= 900 || next.includes("\n\n")) {
      flushReasoningBuffer(channelId, sessionId).catch(() => {});
      return;
    }

    if (reasoningTimerByChannelSession.has(key)) {
      return;
    }
    const timer = setTimeout(() => {
      reasoningTimerByChannelSession.delete(key);
      flushReasoningBuffer(channelId, sessionId).catch(() => {});
    }, 1200);
    reasoningTimerByChannelSession.set(key, timer);
  };

  const clearStreamingStateForSession = (sessionId) => {
    for (const key of toolStatusByChannelSessionPart.keys()) {
      if (key.includes(`:${sessionId}:`)) {
        toolStatusByChannelSessionPart.delete(key);
      }
    }

    for (const key of [...subagentDeliveredByChannelSessionPart]) {
      if (key.includes(`:${sessionId}:`)) {
        subagentDeliveredByChannelSessionPart.delete(key);
      }
    }

    for (const key of partTypeBySessionPart.keys()) {
      if (key.startsWith(`${sessionId}:`)) {
        partTypeBySessionPart.delete(key);
      }
    }
  };

  const markSessionActivity = (sessionId) => {
    const cleanupTimer = streamingCleanupTimerBySession.get(sessionId);
    if (cleanupTimer) {
      clearTimeout(cleanupTimer);
      streamingCleanupTimerBySession.delete(sessionId);
    }
    sessionActivityAtBySession.set(sessionId, Date.now());
  };

  const scheduleStreamingCleanup = (sessionId) => {
    const existing = streamingCleanupTimerBySession.get(sessionId);
    if (existing) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      streamingCleanupTimerBySession.delete(sessionId);
      if ((pendingFinalCountBySession.get(sessionId) || 0) > 0) {
        return;
      }
      sessionActivityAtBySession.delete(sessionId);
      clearStreamingStateForSession(sessionId);
    }, 30000);
    streamingCleanupTimerBySession.set(sessionId, timer);
  };

  const incPendingFinalCount = (sessionId) => {
    const next = (pendingFinalCountBySession.get(sessionId) || 0) + 1;
    pendingFinalCountBySession.set(sessionId, next);
  };

  const decPendingFinalCount = (sessionId) => {
    const current = pendingFinalCountBySession.get(sessionId) || 0;
    if (current <= 1) {
      pendingFinalCountBySession.delete(sessionId);
      scheduleStreamingCleanup(sessionId);
      return;
    }
    pendingFinalCountBySession.set(sessionId, current - 1);
  };

  const clearPendingFinalForKey = (key, sessionId) => {
    const timer = pendingFinalTimerByChannelSession.get(key);
    if (timer) {
      clearTimeout(timer);
      pendingFinalTimerByChannelSession.delete(key);
    }

    if (pendingFinalByChannelSession.has(key)) {
      pendingFinalByChannelSession.delete(key);
      decPendingFinalCount(sessionId);
    }
  };

  const clearTransientSessionState = (sessionId) => {
    const cleanupTimer = streamingCleanupTimerBySession.get(sessionId);
    if (cleanupTimer) {
      clearTimeout(cleanupTimer);
      streamingCleanupTimerBySession.delete(sessionId);
    }

    for (const key of [...reasoningTimerByChannelSession.keys()]) {
      if (!key.endsWith(`:${sessionId}`)) {
        continue;
      }
      const timer = reasoningTimerByChannelSession.get(key);
      if (timer) {
        clearTimeout(timer);
      }
      reasoningTimerByChannelSession.delete(key);
    }

    for (const key of [...reasoningBufferByChannelSession.keys()]) {
      if (key.endsWith(`:${sessionId}`)) {
        reasoningBufferByChannelSession.delete(key);
      }
    }

    for (const key of [...pendingFinalByChannelSession.keys()]) {
      if (!key.endsWith(`:${sessionId}`)) {
        continue;
      }
      clearPendingFinalForKey(key, sessionId);
    }

    pendingFinalCountBySession.delete(sessionId);
    sessionActivityAtBySession.delete(sessionId);
    clearStreamingStateForSession(sessionId);
  };

  const waitForSessionReady = async (sessionId, timeoutMs = 10000) => {
    const started = Date.now();
    let last = { type: "unknown" };
    while (Date.now() - started < timeoutMs) {
      last = await api.getSessionStatus(sessionId).catch(() => ({ type: "unknown" }));
      if (last?.type !== "busy" && last?.type !== "retry") {
        return last;
      }
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
    return last;
  };

  const reloadManagedSession = async (sessionId) => {
    await api.abortSession(sessionId).catch(() => {});
    clearTransientSessionState(sessionId);
    return waitForSessionReady(sessionId);
  };

  const persistRuntimeState = async () => {
    const lastDeliveredStopMessageIdByChannelSession = {};
    for (const [channelId, state] of stateStore.entries()) {
      for (const [sessionId, stopId] of Object.entries(state.lastDeliveredStopMessageIdBySession || {})) {
        if (!sessionId || !stopId) {
          continue;
        }
        lastDeliveredStopMessageIdByChannelSession[`${channelId}:${sessionId}`] = stopId;
      }
    }

    const payload = {
      controlChannelId,
      controlSessionId,
      managedSessionByChannelId: Object.fromEntries(managedSessionByChannelId),
      lastDeliveredStopMessageIdByChannelSession,
      updatedAt: Date.now()
    };
    await saveRuntimeState(runtimeStatePath, payload).catch((error) => {
      logWarn(`Failed to save runtime state: ${error.message}`);
    });
  };

  const bindManagedChannel = (channelId, sessionId, options = {}) => {
    const activate = options.activate;
    managedSessionByChannelId.set(channelId, sessionId);
    managedChannelBySessionId.set(sessionId, channelId);

    const state = stateStore.get(channelId);
    state.channelMode = "session";
    if (typeof activate === "boolean") {
      state.watchEnabled = activate;
    }
    state.selectedSessionId = sessionId;

    const runtimeKey = `${channelId}:${sessionId}`;
    const runtimeCursor = String(runtimeCursorByChannelSession[runtimeKey] || "").trim();
    if (runtimeCursor) {
      state.lastDeliveredStopMessageIdBySession[sessionId] = runtimeCursor;
    }
  };

  const deactivateManagedChannel = async (channel) => {
    const channelId = channel.id;
    const sessionId = managedSessionByChannelId.get(channelId) || "";
    if (!sessionId) {
      return "This channel is not bound to a managed session.";
    }

    const state = stateStore.get(channelId);
    state.channelMode = "session";
    state.watchEnabled = false;
    state.selectedSessionId = sessionId;

    const reloadStatus = await reloadManagedSession(sessionId);

    await persistRuntimeState();
    return [
      `Deactivated subchannel for ${sessionId}.`,
      "This channel stays mapped to the session.",
      `Session reloaded in-place (${statusToText(reloadStatus)}).`,
      "Any in-flight run was interrupted.",
      "Run /activate any time to reload again, catch up transcript, and resume live streaming."
    ].join("\n");
  };

  const activateManagedChannel = async (channel) => {
    const channelId = channel.id;
    const sessionId = managedSessionByChannelId.get(channelId) || "";
    if (!sessionId) {
      return {
        status: "not_managed",
        text: "This channel is not a managed OpenCode subchannel."
      };
    }

    const state = stateStore.get(channelId);
    state.channelMode = "session";
    state.watchEnabled = false;
    state.selectedSessionId = sessionId;

    const reloadStatus = await reloadManagedSession(sessionId);

    const findLastCursorInChannel = async () => {
      let before = undefined;
      for (let page = 0; page < 8; page += 1) {
        const batch = await channel.messages.fetch({ limit: 100, before }).catch(() => null);
        if (!batch || batch.size === 0) {
          return "";
        }

        for (const msg of batch.values()) {
          if (msg.author?.id !== client.user?.id) {
            continue;
          }
          // Prefer cursor on "real" assistant reply posts (contain notify mention),
          // and then fall back to any bot cursor-bearing message.
          if (config.notifyUserId && msg.content.includes(`<@${config.notifyUserId}>`)) {
            const mentionedMarker = parseCursorMarkerFromText(msg.content, sessionId);
            if (mentionedMarker) {
              return mentionedMarker;
            }
          }
          const marker = parseCursorMarkerFromText(msg.content, sessionId);
          if (marker) {
            return marker;
          }
        }

        const oldest = batch.last();
        if (!oldest) {
          return "";
        }
        before = oldest.id;
      }
      return "";
    };

    const memoryCursorStopMessageId = String(state.lastDeliveredStopMessageIdBySession[sessionId] || "").trim();
    const cursorStopMessageId = memoryCursorStopMessageId || (await findLastCursorInChannel());

    const rows = await api.listMessages(sessionId, 100000);
    const entries = collectAllAssistantEntries(rows, {
      afterMessageId: cursorStopMessageId
    });

    const latestAssistantMessageId = [...rows]
      .sort((a, b) => (b?.info?.time?.created || 0) - (a?.info?.time?.created || 0))
      .find((row) => row?.info?.role === "assistant")?.info?.id || "";

    state.watchEnabled = true;

    return {
      status: "ok",
      sessionId,
      entries,
      cursorStopMessageId,
      latestAssistantMessageId,
      reloadStatus
    };
  };

  const syncPendingRequestsFromApi = async () => {
    const [permissions, questions] = await Promise.all([
      api.listPendingPermissions().catch(() => []),
      api.listPendingQuestions().catch(() => [])
    ]);

    pendingPermissionByRequestId.clear();
    for (const row of permissions) {
      if (!row?.id) {
        continue;
      }
      pendingPermissionByRequestId.set(row.id, row);
    }

    pendingQuestionByRequestId.clear();
    multiQuestionDraftByRequestId.clear();
    multiQuestionCustomByToken.clear();
    for (const row of questions) {
      if (!row?.id) {
        continue;
      }
      pendingQuestionByRequestId.set(row.id, row);
    }
  };

  const resolveTextChannelByName = async (client, guildId, channelName) => {
    const guild = await client.guilds.fetch(guildId);
    const channels = await guild.channels.fetch();
    for (const channel of channels.values()) {
      if (!isGuildTextChannel(channel)) {
        continue;
      }
      if (channel.name === channelName) {
        return channel;
      }
    }
    return null;
  };

  const resolveControlChannel = async (client) => {
    if (controlChannelId) {
      const byId = await client.channels.fetch(controlChannelId).catch(() => null);
      if (isGuildTextChannel(byId)) {
        return byId;
      }
      logWarn(`Configured control channel id ${controlChannelId} is not an accessible guild text channel.`);
    }

    const channelName = String(config.controlChannelName || "").trim();
    if (!channelName) {
      return null;
    }

    if (config.discordGuildId) {
      return resolveTextChannelByName(client, config.discordGuildId, channelName).catch(() => null);
    }

    for (const guildId of client.guilds.cache.keys()) {
      const channel = await resolveTextChannelByName(client, guildId, channelName).catch(() => null);
      if (channel) {
        return channel;
      }
    }

    return null;
  };

  const sendRestartNotification = async (readyClient) => {
    const message = [
      "OpenCode Discord Bridge restarted.",
      `Host time: ${new Date().toLocaleString()}`,
      `OpenCode URL: ${config.opencodeBaseUrl}`,
      controlSessionId ? `Control session: ${controlSessionId}` : "Control session: not ready"
    ].join("\n");

    if (config.notifyChannelIds && config.notifyChannelIds.length > 0) {
      for (const channelId of config.notifyChannelIds) {
        const channel = await readyClient.channels.fetch(channelId).catch(() => null);
        if (channel && channel.isTextBased()) {
          await enqueueChannelMessage(channel, message);
        }
      }
      return;
    }

    const channelName = String(config.notifyChannelName || "").trim();
    if (!channelName) {
      return;
    }

    if (config.discordGuildId) {
      const channel = await resolveTextChannelByName(readyClient, config.discordGuildId, channelName).catch(() => null);
      if (channel) {
        await enqueueChannelMessage(channel, message);
        logInfo(`Sent restart notification to #${channelName} (${channel.id}) in guild ${config.discordGuildId}.`);
        return;
      }
      logWarn(`Restart notification skipped: #${channelName} not found in guild ${config.discordGuildId}.`);
      return;
    }

    for (const guildId of readyClient.guilds.cache.keys()) {
      const channel = await resolveTextChannelByName(readyClient, guildId, channelName).catch(() => null);
      if (!channel) {
        continue;
      }
      await enqueueChannelMessage(channel, message);
      logInfo(`Sent restart notification to #${channelName} (${channel.id}) in guild ${guildId}.`);
      return;
    }

    logWarn(`Restart notification skipped: #${channelName} not found in any connected guild.`);
  };

  const discoverManagedSessionChannels = async (controlChannel) => {
    const guild = controlChannel.guild;
    const channels = await guild.channels.fetch();
    for (const channel of channels.values()) {
      if (!isGuildTextChannel(channel)) {
        continue;
      }
      if (!channel.topic) {
        continue;
      }
      const sessionId = extractManagedSessionFromTopic(channel.topic);
      if (!sessionId) {
        continue;
      }
      bindManagedChannel(channel.id, sessionId, { activate: false });
    }
  };

  const hydrateManagedMappingsFromRuntime = async (client) => {
    const fromRuntime = runtimeState.managedSessionByChannelId;
    if (!fromRuntime || typeof fromRuntime !== "object") {
      return;
    }
    for (const [channelId, sessionId] of Object.entries(fromRuntime)) {
      if (!channelId || !sessionId) {
        continue;
      }
      const channel = await client.channels.fetch(channelId).catch(() => null);
      if (!isGuildTextChannel(channel)) {
        continue;
      }
      bindManagedChannel(channelId, sessionId, { activate: false });
    }
  };

  const remapManagedChannelsToDirectoryCategories = async (controlChannel) => {
    const missing = getMissingBotPermissions(controlChannel);
    if (missing.includes("ManageChannels")) {
      await enqueueChannelMessage(
        controlChannel,
        "Warning: missing `Manage Channels`; cannot remap session channels to directory categories."
      );
      return;
    }
    if (missing.includes("ManageRoles")) {
      await enqueueChannelMessage(
        controlChannel,
        "Warning: missing `Manage Roles` permission (required by your policy)."
      );
    }

    for (const [channelId, sessionId] of managedSessionByChannelId.entries()) {
      const channel = await controlChannel.guild.channels.fetch(channelId).catch(() => null);
      if (!isGuildTextChannel(channel)) {
        continue;
      }

      let session;
      try {
        session = await api.getSession(sessionId);
      } catch {
        continue;
      }

      const placement = await ensureSessionDirectoryCategory(controlChannel, session.directory || "");
      if (!placement.categoryId) {
        continue;
      }
      if (channel.parentId === placement.categoryId) {
        continue;
      }
      await channel.setParent(placement.categoryId, { lockPermissions: false }).catch(() => {});
    }
  };

  const ensureControlSession = async () => {
    if (controlSessionId) {
      return controlSessionId;
    }

    const created = await api.createSession({
      title: "Discord Control Agent"
    });
    const createdId = created?.id || "";
    if (!createdId) {
      throw new Error("Failed to create control session via OpenCode API.");
    }
    controlSessionId = createdId;
    await persistRuntimeState();
    logInfo(`Created new control session ${controlSessionId}.`);
    return controlSessionId;
  };

  const listSessionsForControl = async (controlState, mode, limit, minutes) => {
    const normalizedMode = String(mode || "all").toLowerCase();

    if (normalizedMode === "running") {
      const sessions = await api.listSessions();
      const statusMap = await api.getStatusMap();
      const rows = sessions
        .filter((session) => {
          const status = statusMap[session.id];
          return status && status.type && status.type !== "idle";
        })
        .sort((a, b) => (b?.time?.updated || 0) - (a?.time?.updated || 0));

      controlState.lastListedSessionIds = rows.map((session) => session.id);

      if (rows.length === 0) {
        return "No currently busy sessions visible from current OpenCode API.";
      }

      const lines = rows.map((session, index) => {
        const title = compact(session.title || "(untitled)", 58);
        const updated = formatTimestamp(session?.time?.updated);
        const status = statusToText(statusMap[session.id]);
        return `[${index + 1}] ${session.id} | ${status} | ${title} | ${updated}`;
      });
      lines.push("");
      lines.push("Tip: say 'launch session [n]'.");
      return lines.join("\n");
    }

    if (normalizedMode === "hot") {
      const boundedMinutes = Math.max(1, Math.min(240, Number.parseInt(String(minutes || 30), 10) || 30));
      const threshold = Date.now() - boundedMinutes * 60 * 1000;
      const sessions = await api.listSessions();
      const rows = sessions
        .filter((session) => (session?.time?.updated || 0) >= threshold)
        .sort((a, b) => (b?.time?.updated || 0) - (a?.time?.updated || 0));

      controlState.lastListedSessionIds = rows.map((session) => session.id);

      if (rows.length === 0) {
        return `No sessions updated in last ${boundedMinutes} minutes.`;
      }

      const lines = rows.map((session, index) => {
        const title = compact(session.title || "(untitled)", 58);
        const updated = formatTimestamp(session?.time?.updated);
        return `[${index + 1}] ${session.id} | ${title} | ${updated}`;
      });
      lines.push("");
      lines.push("Tip: say 'launch session [n]'.");
      return lines.join("\n");
    }

    const boundedLimit = Math.max(1, Math.min(30, Number.parseInt(String(limit || config.maxSessionsList), 10) || config.maxSessionsList));
    const sessions = await api.listSessions();
    sessions.sort((a, b) => (b?.time?.updated || 0) - (a?.time?.updated || 0));
    const rows = sessions.slice(0, boundedLimit);
    controlState.lastListedSessionIds = rows.map((session) => session.id);

    if (rows.length === 0) {
      return "No sessions found.";
    }

    const lines = rows.map((session, index) => {
      const title = compact(session.title || "(untitled)", 58);
      const updated = formatTimestamp(session?.time?.updated);
      return `[${index + 1}] ${session.id} | ${title} | ${updated}`;
    });
    lines.push("");
    lines.push("Tip: say 'launch session [n]'.");
    return lines.join("\n");
  };

  const launchSessionToSubchannel = async (controlChannel, controlState, rawRef) => {
    if (!rawRef) {
      return "Usage: launch session [n] or launch session <session_id>.";
    }

    const resolved = resolveSessionReference(rawRef, controlState.lastListedSessionIds || []);
    if (resolved.error === "index_not_found") {
      return "Unknown index. Ask for sessions first, then use [n].";
    }
    if (resolved.error || !resolved.sessionId) {
      return "Missing session reference.";
    }

    const sessionId = resolved.sessionId;

    const missing = getMissingBotPermissions(controlChannel);
    if (missing.includes("ManageChannels")) {
      return [
        "Cannot launch a session channel: missing Discord permission `Manage Channels`.",
        missing.includes("ManageRoles")
          ? "Bot is also missing `Manage Roles` (required by your policy)."
          : "Grant that permission to the bot role, then try `launch session [n]` again."
      ].join("\n");
    }
    if (missing.includes("ManageRoles")) {
      await enqueueChannelMessage(
        controlChannel,
        "Warning: bot is missing `Manage Roles` permission. Category mapping will still work but role management is unavailable."
      );
    }

    const existingChannelId = managedChannelBySessionId.get(sessionId);
    if (existingChannelId) {
      const existing = await controlChannel.guild.channels.fetch(existingChannelId).catch(() => null);
      if (isGuildTextChannel(existing)) {
        let matched;
        try {
          matched = await api.getSession(sessionId);
        } catch {
          matched = null;
        }
        if (matched) {
          const placement = await ensureSessionDirectoryCategory(controlChannel, matched.directory || "");
          if (placement.warning) {
            await enqueueChannelMessage(controlChannel, `Warning: ${placement.warning}`);
          }
          if (placement.categoryId && existing.parentId !== placement.categoryId) {
            await existing.setParent(placement.categoryId, { lockPermissions: false }).catch(() => {});
          }
        }
        bindManagedChannel(existing.id, sessionId, { activate: false });
        await persistRuntimeState();
        return `Session ${sessionId} already mapped to <#${existing.id}> (standby until first message).`;
      }
    }

    let matched;
    try {
      matched = await api.getSession(sessionId);
    } catch (error) {
      if (error?.message && error.message.includes("failed (404)")) {
        return `Session not found: ${sessionId}`;
      }
      throw error;
    }

    const categoryPlacement = await ensureSessionDirectoryCategory(controlChannel, matched.directory || "");
    if (categoryPlacement.warning) {
      await enqueueChannelMessage(controlChannel, `Warning: ${categoryPlacement.warning}`);
    }

    const channelName = slugifySessionChannelName(matched.title || "session", sessionId);
    let created;
    try {
      created = await controlChannel.guild.channels.create({
        name: channelName,
        type: ChannelType.GuildText,
        parent: categoryPlacement.categoryId || controlChannel.parentId || undefined,
        topic: `${SESSION_TOPIC_PREFIX} ${sessionId}`
      });
    } catch (error) {
      if (error?.message && /Missing Permissions/i.test(error.message)) {
        return [
          "Discord denied channel creation (Missing Permissions).",
          "Grant `Manage Channels` to the bot role, then retry `launch session [n]`."
        ].join("\n");
      }
      throw error;
    }

    bindManagedChannel(created.id, sessionId, { activate: false });
    await persistRuntimeState();

    await enqueueChannelMessage(
      created,
      [
        `Bound to OpenCode session ${sessionId}.`,
        "Standby mode: run /activate to reload this session, replay catch-up transcript, and start live streaming.",
        "After activation, talk naturally in this channel. Allowed slash commands here: /activate, /interrupt, /deactivate."
      ].join("\n")
    );

    return `Launched ${sessionId} in <#${created.id}> (standby until first message).`;
  };

  const executeBridgeToolCall = async (toolCall, controlChannel, controlState) => {
    if (!toolCall || typeof toolCall !== "object") {
      return "Tool call ignored: invalid payload.";
    }

    const toolName = String(toolCall.tool || "").trim().toLowerCase();
    const args = (toolCall.args && typeof toolCall.args === "object") ? toolCall.args : toolCall;

    const resolveTargetSession = (required) => {
      const rawRef = String(args.session || args.ref || "").trim();
      if (rawRef) {
        const resolved = resolveSessionReference(rawRef, controlState.lastListedSessionIds || []);
        if (resolved.error === "index_not_found") {
          return { sessionId: "", error: "Unknown index. Ask for sessions first, then use [n]." };
        }
        if (resolved.error || !resolved.sessionId) {
          return { sessionId: "", error: "Missing session reference." };
        }
        return { sessionId: resolved.sessionId, error: "" };
      }

      const selected = String(controlState.selectedSessionId || "").trim();
      if (!required || selected) {
        return { sessionId: selected, error: "" };
      }

      return { sessionId: "", error: "No session selected. Use use_session first." };
    };

    if (toolName === "help") {
      return buildControlHelpText();
    }

    if (toolName === "list_sessions" || toolName === "sessions") {
      const mode = String(args.mode || "all").toLowerCase();
      const limit = args.limit;
      const minutes = args.minutes;
      return listSessionsForControl(controlState, mode, limit, minutes);
    }

    if (toolName === "launch_session" || toolName === "launch") {
      const rawRef = String(args.session || args.ref || "").trim();
      return launchSessionToSubchannel(controlChannel, controlState, rawRef);
    }

    if (toolName === "use_session" || toolName === "use" || toolName === "select") {
      const resolved = resolveTargetSession(true);
      if (resolved.error) {
        return resolved.error;
      }
      controlState.selectedSessionId = resolved.sessionId;
      return `Selected session: ${resolved.sessionId}`;
    }

    if (toolName === "status") {
      const resolved = resolveTargetSession(true);
      if (resolved.error) {
        return resolved.error;
      }
      const status = await api.getSessionStatus(resolved.sessionId);
      return `Session ${resolved.sessionId}: ${statusToText(status)}`;
    }

    if (toolName === "watch") {
      const mode = String(args.mode || "").toLowerCase();
      if (mode !== "on" && mode !== "off") {
        return "Usage: watch mode:on|off session:<optional>.";
      }
      const resolved = resolveTargetSession(true);
      if (resolved.error) {
        return resolved.error;
      }
      controlState.selectedSessionId = resolved.sessionId;
      controlState.watchEnabled = mode === "on";
      return `Watch ${controlState.watchEnabled ? "enabled" : "disabled"} for ${resolved.sessionId}`;
    }

    if (toolName === "interrupt" || toolName === "abort") {
      const resolved = resolveTargetSession(true);
      if (resolved.error) {
        return resolved.error;
      }
      await api.abortSession(resolved.sessionId);
      return `Interrupt requested for ${resolved.sessionId}`;
    }

    if (toolName === "ask" || toolName === "prompt") {
      const prompt = String(args.prompt || args.text || "").trim();
      if (!prompt) {
        return "Usage: ask prompt:<text> session:<optional>.";
      }

      const resolved = resolveTargetSession(true);
      if (resolved.error) {
        return resolved.error;
      }

      const noReplyRaw = String(args.noReply || "").toLowerCase();
      const noReply = noReplyRaw === "1" || noReplyRaw === "true" || noReplyRaw === "yes";

      await api.promptAsync(resolved.sessionId, prompt, {
        agent: args.agent ? String(args.agent) : undefined,
        system: args.system ? String(args.system) : undefined,
        noReply
      });
      controlState.askStreamUntilBySession[resolved.sessionId] = Date.now() + config.askFollowupTimeoutMs;
      return `Queued prompt on ${resolved.sessionId}.`;
    }

    if (toolName === "tail") {
      const resolved = resolveTargetSession(true);
      if (resolved.error) {
        return resolved.error;
      }

      const count = Math.max(1, Math.min(20, Number.parseInt(String(args.count || config.defaultTailCount), 10) || config.defaultTailCount));
      const rows = await api.listMessages(resolved.sessionId, 120);
      if (rows.length === 0) {
        return "No messages yet.";
      }

      const entries = collectLatestAssistantEntries(rows, count);
      if (entries.length === 0) {
        return "No assistant entries found yet.";
      }

      return entries
        .map((entry) => {
          const label = entry.kind === "subagent"
            ? "Subagent"
            : entry.kind.charAt(0).toUpperCase() + entry.kind.slice(1);
          return `[${formatTimestamp(entry.created)}] ${label}: ${entry.text}`;
        })
        .join("\n");
    }

    return `Unsupported bridge tool: ${toolName}`;
  };

  const deliverAssistantStopToChannel = async (channelId, state, sessionId, stopMessageId) => {
    const rows = await api.listMessages(sessionId, 120);
    const turnMessages = collectAssistantTurnByParent(rows, stopMessageId);
    const allParts = [];
    for (const message of turnMessages) {
      for (const part of message.parts || []) {
        allParts.push(part);
      }
    }

    const summary = summarizeAssistantTurn(allParts);
    const channel = await client.channels.fetch(channelId).catch(() => null);
    if (!channel || !channel.isTextBased()) {
      return;
    }

    if (controlChannelId && channelId === controlChannelId && sessionId === controlSessionId) {
      const parsed = extractBridgeToolCalls(summary.response);
      if (parsed.cleanText) {
        await enqueueChannelMessage(
          channel,
          appendCursorMarker(withNotifyMention(parsed.cleanText, config.notifyUserId), sessionId, stopMessageId)
        );
      }
      for (const parseError of parsed.parseErrors) {
        await enqueueChannelMessage(channel, `Bridge tool parse error: ${parseError}`);
      }
      for (const toolCall of parsed.calls) {
        const result = await executeBridgeToolCall(toolCall, channel, state);
        await enqueueChannelMessage(channel, result);
      }

      if (!parsed.cleanText && parsed.calls.length === 0 && !summary.response) {
        if (summary.tools.length > 0) {
          await enqueueChannelMessage(
            channel,
            appendCursorMarker(`Tools: ${summary.tools.join(" | ")}`, sessionId, stopMessageId)
          );
        } else {
          await enqueueChannelMessage(
            channel,
            appendCursorMarker(`Session ${sessionId} completed.`, sessionId, stopMessageId)
          );
        }
      }
      state.lastDeliveredStopMessageIdBySession[sessionId] = stopMessageId;
      await persistRuntimeState();
      return;
    }

    if (managedSessionByChannelId.get(channelId) === sessionId || state.channelMode === "session") {
      if (summary.response) {
        await enqueueChannelMessage(
          channel,
          appendCursorMarker(withNotifyMention(summary.response, config.notifyUserId), sessionId, stopMessageId)
        );
      } else if (summary.tools.length > 0) {
        await enqueueChannelMessage(
          channel,
          appendCursorMarker(`Tools: ${summary.tools.join(" | ")}`, sessionId, stopMessageId)
        );
      } else {
        await enqueueChannelMessage(channel, appendCursorMarker("(no text response)", sessionId, stopMessageId));
      }
      state.lastDeliveredStopMessageIdBySession[sessionId] = stopMessageId;
      await persistRuntimeState();
      return;
    }

    const lines = [`Session ${sessionId} completed.`];
    if (summary.thinking) {
      lines.push(`Think: ${summary.thinking}`);
    }
    if (summary.tools.length > 0) {
      lines.push(`Tools: ${summary.tools.join(" | ")}`);
    }
    if (summary.response) {
      lines.push(`Response: ${summary.response}`);
    }
    if (summary.response) {
      await enqueueChannelMessage(
        channel,
        appendCursorMarker(withNotifyMention(lines.join("\n"), config.notifyUserId), sessionId, stopMessageId)
      );
      state.lastDeliveredStopMessageIdBySession[sessionId] = stopMessageId;
      await persistRuntimeState();
      return;
    }
    await enqueueChannelMessage(channel, appendCursorMarker(lines.join("\n"), sessionId, stopMessageId));
    state.lastDeliveredStopMessageIdBySession[sessionId] = stopMessageId;
    await persistRuntimeState();
  };

  const scheduleAssistantStopDelivery = (channelId, state, sessionId, stopMessageId) => {
    const key = `${channelId}:${sessionId}`;
    const delivered = state.lastDeliveredStopMessageIdBySession[sessionId] === stopMessageId;
    if (delivered) {
      return;
    }

    const previous = pendingFinalByChannelSession.get(key);
    if (previous && previous.stopMessageId === stopMessageId) {
      const existingTimer = pendingFinalTimerByChannelSession.get(key);
      if (existingTimer) {
        return;
      }
    }

    if (!previous || previous.stopMessageId !== stopMessageId) {
      if (previous) {
        clearPendingFinalForKey(key, sessionId);
      }
      pendingFinalByChannelSession.set(key, {
        stopMessageId,
        startedAt: Date.now()
      });
      incPendingFinalCount(sessionId);
    }

    const tick = async () => {
      const pending = pendingFinalByChannelSession.get(key);
      if (!pending || pending.stopMessageId !== stopMessageId) {
        return;
      }

      if (state.lastDeliveredStopMessageIdBySession[sessionId] === stopMessageId) {
        clearPendingFinalForKey(key, sessionId);
        return;
      }

      const lastActivity = sessionActivityAtBySession.get(sessionId) || 0;
      const quietFor = Date.now() - lastActivity;
      const elapsed = Date.now() - pending.startedAt;
      const ready = quietFor >= 900 || elapsed >= 8000;

      if (!ready) {
        const timer = setTimeout(() => {
          pendingFinalTimerByChannelSession.delete(key);
          tick().catch(() => {});
        }, 300);
        pendingFinalTimerByChannelSession.set(key, timer);
        return;
      }

      clearPendingFinalForKey(key, sessionId);
      await flushReasoningBuffer(channelId, sessionId);
      await deliverAssistantStopToChannel(channelId, state, sessionId, stopMessageId);
    };

    const timer = setTimeout(() => {
      pendingFinalTimerByChannelSession.delete(key);
      tick().catch(() => {});
    }, 350);
    pendingFinalTimerByChannelSession.set(key, timer);
  };

  await registerCommands(config);

  const intents = [GatewayIntentBits.Guilds];
  if (config.enableNaturalChat) {
    intents.push(GatewayIntentBits.GuildMessages);
    intents.push(GatewayIntentBits.MessageContent);
  }

  client = new Client({
    intents
  });

  client.once(Events.ClientReady, (readyClient) => {
    (async () => {
      logInfo(`Discord client ready as ${readyClient.user.tag}.`);

      const controlChannel = await resolveControlChannel(readyClient);
      if (!controlChannel) {
        logWarn("Control channel not found. Set DISCORD_CONTROL_CHANNEL_ID or DISCORD_CONTROL_CHANNEL_NAME.");
      } else {
        controlChannelId = controlChannel.id;

        const controlCategoryResult = await ensureControlChannelCategory(controlChannel);
        if (controlCategoryResult.warning) {
          await enqueueChannelMessage(controlChannel, `Warning: ${controlCategoryResult.warning}`);
          logWarn(controlCategoryResult.warning);
        }

        await hydrateManagedMappingsFromRuntime(readyClient);
        await discoverManagedSessionChannels(controlChannel);
        await remapManagedChannelsToDirectoryCategories(controlChannel);

        await ensureControlSession();
        await getRolePermissionPolicy(rolePolicyCache, true);
        await syncPendingRequestsFromApi();

        const controlState = stateStore.get(controlChannelId);
        controlState.channelMode = "control";
        controlState.watchEnabled = true;
        controlState.selectedSessionId = controlSessionId;
        const controlCursorKey = `${controlChannelId}:${controlSessionId}`;
        const controlCursor = String(runtimeCursorByChannelSession[controlCursorKey] || "").trim();
        if (controlCursor) {
          controlState.lastDeliveredStopMessageIdBySession[controlSessionId] = controlCursor;
        }

        await persistRuntimeState();
      }

      await sendRestartNotification(readyClient);

      if (!config.enableNaturalChat) {
        logWarn("Natural chat mode is disabled. Set DISCORD_ENABLE_NATURAL_CHAT=true after enabling Message Content intent.");
      }
    })().catch((error) => {
      logError(`Ready hook failed: ${error.message}`, error);
    });
  });

  client.on(Events.InteractionCreate, async (interaction) => {
    try {
      const syntheticMessage = {
        author: { id: interaction.user?.id || "" },
        channelId: interaction.channelId
      };

      if (interaction.isButton()) {
        if (!isAllowedUser(config, interaction.user.id)) {
          await interaction.reply({ content: "Not authorized for this bridge.", ephemeral: true });
          return;
        }
        if (!isAllowedMessage(config, syntheticMessage, controlChannelId, managedSessionByChannelId)) {
          await interaction.reply({ content: "Not authorized for this channel.", ephemeral: true });
          return;
        }

        const customId = String(interaction.customId || "");

        if (customId.startsWith(PERM_BUTTON_PREFIX)) {
          const [, requestId, decision] = customId.split(":");
          if (!requestId || !decision) {
            await interaction.reply({ content: "Invalid permission action payload.", ephemeral: true });
            return;
          }

          await api.replyPermission(requestId, decision);
          pendingPermissionByRequestId.delete(requestId);
          clearAnnouncedRequest(announcedPermissionByChannelRequest, requestId);
          await interaction.reply({ content: `Permission ${requestId}: replied \`${decision}\`.`, ephemeral: true });
          return;
        }

        if (customId.startsWith(QUESTION_REJECT_PREFIX)) {
          const [, requestId] = customId.split(":");
          if (!requestId) {
            await interaction.reply({ content: "Invalid question action payload.", ephemeral: true });
            return;
          }

          await api.rejectQuestion(requestId);
          pendingQuestionByRequestId.delete(requestId);
          multiQuestionDraftByRequestId.delete(requestId);
          clearCustomQuestionTokens(multiQuestionCustomByToken, requestId);
          clearAnnouncedRequest(announcedQuestionByChannelRequest, requestId);
          await interaction.reply({ content: `Question ${requestId}: rejected.`, ephemeral: true });
          return;
        }

        if (customId.startsWith(QUESTION_CUSTOM_PREFIX)) {
          const [, requestId] = customId.split(":");
          if (!requestId) {
            await interaction.reply({ content: "Invalid question action payload.", ephemeral: true });
            return;
          }

          const modal = new ModalBuilder()
            .setCustomId(`${QUESTION_MODAL_PREFIX}${requestId}`)
            .setTitle("Answer question");
          const input = new TextInputBuilder()
            .setCustomId(QUESTION_MODAL_INPUT_ID)
            .setLabel("Your answer")
            .setStyle(TextInputStyle.Short)
            .setRequired(true)
            .setMaxLength(300);

          modal.addComponents(new ActionRowBuilder().addComponents(input));
          await interaction.showModal(modal);
          return;
        }

        if (customId.startsWith(QUESTION_MULTI_PREFIX)) {
          const [, requestId] = customId.split(":");
          if (!requestId) {
            await interaction.reply({ content: "Invalid question action payload.", ephemeral: true });
            return;
          }

          await interaction.reply({
            content: `Use /question_reply request_id:${requestId} answers_json:[[\"option\"],[\"option\"]] for this multi-question request.`,
            ephemeral: true
          });
          return;
        }

        if (customId.startsWith(QUESTION_MULTI_SUBMIT_PREFIX)) {
          const [, requestId] = customId.split(":");
          if (!requestId) {
            await interaction.reply({ content: "Invalid question action payload.", ephemeral: true });
            return;
          }

          const request = pendingQuestionByRequestId.get(requestId);
          if (!request) {
            await interaction.reply({ content: `Question ${requestId} is no longer pending.`, ephemeral: true });
            return;
          }

          const questions = Array.isArray(request.questions) ? request.questions : [];
          const draft = multiQuestionDraftByRequestId.get(requestId) || { answers: [] };
          const answers = Array.isArray(draft.answers) ? draft.answers : [];

          const missing = [];
          for (let i = 0; i < questions.length; i += 1) {
            const one = Array.isArray(answers[i]) ? answers[i] : [];
            if (one.length === 0) {
              missing.push(i + 1);
            }
          }

          if (missing.length > 0) {
            await interaction.reply({
              content: `Question ${requestId}: missing answers for #${missing.join(", #")}. Select each dropdown first.`,
              ephemeral: true
            });
            return;
          }

          await api.replyQuestion(requestId, answers);
          pendingQuestionByRequestId.delete(requestId);
          multiQuestionDraftByRequestId.delete(requestId);
          clearCustomQuestionTokens(multiQuestionCustomByToken, requestId);
          clearAnnouncedRequest(announcedQuestionByChannelRequest, requestId);
          await interaction.reply({ content: `Question ${requestId}: ${answers.length} answers submitted.`, ephemeral: true });
          return;
        }

        return;
      }

      if (interaction.isStringSelectMenu()) {
        if (!isAllowedUser(config, interaction.user.id)) {
          await interaction.reply({ content: "Not authorized for this bridge.", ephemeral: true });
          return;
        }
        if (!isAllowedMessage(config, syntheticMessage, controlChannelId, managedSessionByChannelId)) {
          await interaction.reply({ content: "Not authorized for this channel.", ephemeral: true });
          return;
        }

        const customId = String(interaction.customId || "");
        if (customId.startsWith(QUESTION_SELECT_PREFIX)) {
          const requestId = customId.slice(QUESTION_SELECT_PREFIX.length);
          const value = String(interaction.values?.[0] || "").trim();
          if (!requestId || !value) {
            await interaction.reply({ content: "Invalid question selection payload.", ephemeral: true });
            return;
          }

          await api.replyQuestion(requestId, [[value]]);
          pendingQuestionByRequestId.delete(requestId);
          multiQuestionDraftByRequestId.delete(requestId);
          clearCustomQuestionTokens(multiQuestionCustomByToken, requestId);
          clearAnnouncedRequest(announcedQuestionByChannelRequest, requestId);
          await interaction.reply({ content: `Question ${requestId}: replied \`${value}\`.`, ephemeral: true });
          return;
        }

        if (customId.startsWith(QUESTION_MULTI_SELECT_PREFIX)) {
          const parts = customId.split(":");
          const requestId = parts[1] || "";
          const indexRaw = parts[2] || "";
          const index = Number.parseInt(indexRaw, 10);
          if (!requestId || Number.isNaN(index)) {
            await interaction.reply({ content: "Invalid multi-question selection payload.", ephemeral: true });
            return;
          }

          const request = pendingQuestionByRequestId.get(requestId);
          if (!request) {
            await interaction.reply({ content: `Question ${requestId} is no longer pending.`, ephemeral: true });
            return;
          }

          const questions = Array.isArray(request.questions) ? request.questions : [];
          if (index < 0 || index >= questions.length) {
            await interaction.reply({ content: "Invalid question index.", ephemeral: true });
            return;
          }

          const selectedRaw = (interaction.values || []).map((x) => String(x || "").trim()).filter(Boolean);
          const selected = selectedRaw.filter((x) => x !== QUESTION_CUSTOM_OPTION_VALUE);
          const wantsCustom = selectedRaw.includes(QUESTION_CUSTOM_OPTION_VALUE);
          const draft = multiQuestionDraftByRequestId.get(requestId) || { answers: [] };
          const nextAnswers = Array.isArray(draft.answers) ? [...draft.answers] : [];

          if (wantsCustom) {
            const token = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
            multiQuestionCustomByToken.set(token, {
              requestId,
              questionIndex: index,
              baseSelected: selected,
              userId: interaction.user.id,
              updatedAt: Date.now()
            });

            const modal = new ModalBuilder()
              .setCustomId(`${QUESTION_MULTI_CUSTOM_MODAL_PREFIX}${token}`)
              .setTitle(`Custom answer Q${index + 1}`);
            const input = new TextInputBuilder()
              .setCustomId(QUESTION_MODAL_INPUT_ID)
              .setLabel("Custom answer")
              .setStyle(TextInputStyle.Short)
              .setRequired(true)
              .setMaxLength(300)
              .setPlaceholder(questions[index]?.multiple === true ? "Option A, Option B" : "One answer");

            modal.addComponents(new ActionRowBuilder().addComponents(input));
            await interaction.showModal(modal);
            return;
          }

          nextAnswers[index] = selected;
          multiQuestionDraftByRequestId.set(requestId, {
            answers: nextAnswers,
            updatedAt: Date.now()
          });

          const completed = nextAnswers.filter((row) => Array.isArray(row) && row.length > 0).length;
          const total = questions.length;
          await interaction.reply({
            content: `Saved answer ${index + 1}/${total} for ${requestId}. Progress: ${completed}/${total}.`,
            ephemeral: true
          });
          return;
        }

        return;
      }

      if (interaction.isModalSubmit()) {
        if (!isAllowedUser(config, interaction.user.id)) {
          await interaction.reply({ content: "Not authorized for this bridge.", ephemeral: true });
          return;
        }
        if (!isAllowedMessage(config, syntheticMessage, controlChannelId, managedSessionByChannelId)) {
          await interaction.reply({ content: "Not authorized for this channel.", ephemeral: true });
          return;
        }

        const customId = String(interaction.customId || "");
        if (customId.startsWith(QUESTION_MULTI_CUSTOM_MODAL_PREFIX)) {
          const token = customId.slice(QUESTION_MULTI_CUSTOM_MODAL_PREFIX.length);
          const entry = multiQuestionCustomByToken.get(token);
          if (!entry) {
            await interaction.reply({ content: "Custom answer context expired. Please reselect the dropdown.", ephemeral: true });
            return;
          }
          if (entry.userId && entry.userId !== interaction.user.id) {
            await interaction.reply({ content: "This custom-answer form belongs to another user.", ephemeral: true });
            return;
          }

          const requestId = entry.requestId;
          const request = pendingQuestionByRequestId.get(requestId);
          if (!request) {
            multiQuestionCustomByToken.delete(token);
            await interaction.reply({ content: `Question ${requestId} is no longer pending.`, ephemeral: true });
            return;
          }

          const questions = Array.isArray(request.questions) ? request.questions : [];
          const index = Number.isInteger(entry.questionIndex) ? entry.questionIndex : -1;
          if (index < 0 || index >= questions.length) {
            multiQuestionCustomByToken.delete(token);
            await interaction.reply({ content: "Invalid question index for custom answer.", ephemeral: true });
            return;
          }

          const raw = String(interaction.fields.getTextInputValue(QUESTION_MODAL_INPUT_ID) || "").trim();
          if (!raw) {
            await interaction.reply({ content: "Custom answer cannot be empty.", ephemeral: true });
            return;
          }

          const customValues = questions[index]?.multiple === true
            ? raw.split(",").map((x) => x.trim()).filter(Boolean)
            : [raw];
          if (customValues.length === 0) {
            await interaction.reply({ content: "Custom answer cannot be empty.", ephemeral: true });
            return;
          }

          const base = Array.isArray(entry.baseSelected) ? entry.baseSelected : [];
          const merged = [...new Set([...base, ...customValues])];
          const draft = multiQuestionDraftByRequestId.get(requestId) || { answers: [] };
          const nextAnswers = Array.isArray(draft.answers) ? [...draft.answers] : [];
          nextAnswers[index] = merged;
          multiQuestionDraftByRequestId.set(requestId, {
            answers: nextAnswers,
            updatedAt: Date.now()
          });
          multiQuestionCustomByToken.delete(token);

          const completed = nextAnswers.filter((row) => Array.isArray(row) && row.length > 0).length;
          await interaction.reply({
            content: `Saved custom answer for #${index + 1}. Progress: ${completed}/${questions.length}.`,
            ephemeral: true
          });
          return;
        }

        if (!customId.startsWith(QUESTION_MODAL_PREFIX)) {
          return;
        }

        const requestId = customId.slice(QUESTION_MODAL_PREFIX.length);
        const value = String(interaction.fields.getTextInputValue(QUESTION_MODAL_INPUT_ID) || "").trim();
        if (!requestId || !value) {
          await interaction.reply({ content: "Question answer cannot be empty.", ephemeral: true });
          return;
        }

        await api.replyQuestion(requestId, [[value]]);
        pendingQuestionByRequestId.delete(requestId);
        multiQuestionDraftByRequestId.delete(requestId);
        clearCustomQuestionTokens(multiQuestionCustomByToken, requestId);
        clearAnnouncedRequest(announcedQuestionByChannelRequest, requestId);
        await interaction.reply({ content: `Question ${requestId}: custom answer submitted.`, ephemeral: true });
        return;
      }

      if (!interaction.isChatInputCommand()) {
        return;
      }

      if (!isAllowedUser(config, interaction.user.id)) {
        const text = "Not authorized for this bridge.";
        await interaction.reply({
          content: text,
          ephemeral: true
        });
        return;
      }

      const cmd = interaction.commandName;
      const inManagedSubchannel = managedSessionByChannelId.has(interaction.channelId);
      const subchannelAllowed =
        cmd === "interrupt" ||
        cmd === "deactivate" ||
        cmd === "activate" ||
        cmd === "exit" ||
        cmd === "pending" ||
        cmd === "perm" ||
        cmd === "question_reply" ||
        cmd === "question_reject";

        if (cmd === "stopall") {
        if (!isAllowedInteraction(config, interaction, controlChannelId)) {
          const text = controlChannelId
            ? `Command /stopall is only available in ${CONTROL_CHANNEL_LABEL}.`
            : "Not authorized for this bridge.";
          await interaction.reply({
            content: text,
            ephemeral: true
          });
          return;
        }

        const baseUrl = String(config.opencodeBaseUrl || "http://127.0.0.1:4211").trim();
        const workspaceDir = String(config.workspaceDir || process.cwd()).trim();
        const bridgeDir = String(config.bridgeDir || path.join(__dirname, "..")).trim();
        const attachCmd = controlSessionId
          ? `opencode attach ${baseUrl} --dir "${workspaceDir}" --session ${controlSessionId}`
          : `opencode attach ${baseUrl} --dir "${workspaceDir}"`;

        const restartLines = [
          "Stopping bridge + managed OpenCode now.",
          "To bring it back in terminal:",
          `\`cd ${bridgeDir}\``,
          "`./bootstrap.ps1 start`",
          "Then check status with: `./bootstrap.ps1 status`",
          "",
          "Optional: reopen local OpenCode TUI on control session:",
          `\`${attachCmd}\``
        ];
        await interaction.reply({ content: restartLines.join("\n") });
        setTimeout(() => {
          scheduleStopAll();
        }, 1200);
        return;
      }

      if (inManagedSubchannel && subchannelAllowed) {
        if (cmd === "deactivate" || cmd === "exit") {
          const channel = await client.channels.fetch(interaction.channelId).catch(() => null);
          if (!channel || !channel.isTextBased()) {
            await interaction.reply({ content: "Channel is unavailable.", ephemeral: true });
            return;
          }
          const text = await deactivateManagedChannel(channel);
          await interaction.reply({ content: text });
          return;
        }

        if (cmd === "activate") {
          const channel = await client.channels.fetch(interaction.channelId).catch(() => null);
          if (!channel || !channel.isTextBased()) {
            await interaction.reply({ content: "Channel is unavailable.", ephemeral: true });
            return;
          }

          await interaction.reply({ content: "Activating subchannel, reloading session, and catching up transcript..." });
          const result = await activateManagedChannel(channel);
          if (result.status !== "ok") {
            await enqueueChannelMessage(channel, result.text || "Activation failed.");
            return;
          }

          const entries = result.entries || [];
          if (entries.length === 0) {
            const latestCursor = result.latestAssistantMessageId || result.cursorStopMessageId || "";
            if (latestCursor) {
              stateStore.get(interaction.channelId).lastDeliveredStopMessageIdBySession[result.sessionId] = latestCursor;
              await persistRuntimeState();
            }
            await enqueueChannelMessage(
              channel,
              latestCursor
                ? `Activated ${result.sessionId}. Session reloaded (${statusToText(result.reloadStatus)}). Already caught up from last Discord cursor.`
                : `Activated ${result.sessionId}. Session reloaded (${statusToText(result.reloadStatus)}). No assistant transcript yet.`
            );
            return;
          }

          await enqueueChannelMessage(
            channel,
            result.cursorStopMessageId
              ? `Activated ${result.sessionId}. Session reloaded (${statusToText(result.reloadStatus)}). Catching up ${entries.length} new transcript entries since ${result.cursorStopMessageId}.`
              : `Activated ${result.sessionId}. Session reloaded (${statusToText(result.reloadStatus)}). Replaying ${entries.length} transcript entries.`
          );
          const lines = entries.map((entry) => {
            const label = entry.kind === "subagent"
              ? "Subagent"
              : entry.kind.charAt(0).toUpperCase() + entry.kind.slice(1);
            return `[${formatTimestamp(entry.created)}] ${label}: ${entry.text}`;
          });
          await enqueueChannelMessage(channel, lines.join("\n"));
          const latestCursor = result.latestAssistantMessageId || result.cursorStopMessageId || "";
          if (latestCursor) {
            stateStore.get(interaction.channelId).lastDeliveredStopMessageIdBySession[result.sessionId] = latestCursor;
            await persistRuntimeState();
          }
          await enqueueChannelMessage(
            channel,
            appendCursorMarker(
              `Catch-up complete for ${result.sessionId}. Live streaming is now active.`,
              result.sessionId,
              latestCursor
            )
          );
          return;
        }

        const state = stateStore.get(interaction.channelId);
        state.channelMode = "session";
        state.selectedSessionId = managedSessionByChannelId.get(interaction.channelId) || state.selectedSessionId;

        const text = await handleSlashCommand({
          interaction,
          config,
          stateStore,
          api,
          enrichPromptText: async ({ interaction, prompt }) => buildUserContextTextFromInteraction(interaction, prompt, rolePolicyCache)
        });

        const chunks = splitMessage(text);
        await interaction.reply({ content: chunks[0] });
        for (let i = 1; i < chunks.length; i += 1) {
          await interaction.followUp({ content: chunks[i] });
        }
        return;
      }

      if (!isAllowedInteraction(config, interaction, controlChannelId)) {
        const text = controlChannelId
          ? `Slash commands are only available in ${CONTROL_CHANNEL_LABEL} (except /activate, /interrupt, /deactivate, /pending, /perm, /question_reply, /question_reject in launched subchannels).`
          : "Not authorized for this bridge.";
        await interaction.reply({
          content: text,
          ephemeral: true
        });
        return;
      }

      const text = await handleSlashCommand({
        interaction,
        config,
        stateStore,
        api,
        enrichPromptText: async ({ interaction, prompt }) => buildUserContextTextFromInteraction(interaction, prompt, rolePolicyCache)
      });

      const chunks = splitMessage(text);
      await interaction.reply({ content: chunks[0] });
      for (let i = 1; i < chunks.length; i += 1) {
        await interaction.followUp({ content: chunks[i] });
      }
    } catch (error) {
      const interactionLabel = interaction.isChatInputCommand()
        ? `/${interaction.commandName}`
        : `${interaction.type}`;
      logError(`Interaction ${interactionLabel} failed: ${error.message}`);
      const message = `Interaction failed: ${error.message}`;
      if (interaction.replied || interaction.deferred) {
        await interaction.followUp({ content: message, ephemeral: true }).catch(() => {});
      } else {
        await interaction.reply({ content: message, ephemeral: true }).catch(() => {});
      }
    }
  });

  client.on(Events.MessageCreate, async (message) => {
    if (!config.enableNaturalChat) {
      return;
    }

    if (!message || !message.inGuild()) {
      return;
    }
    if (message.author?.bot) {
      return;
    }

    if (!isAllowedMessage(config, message, controlChannelId, managedSessionByChannelId)) {
      return;
    }

    const content = String(message.content || "").trim();
    const imagePayload = await buildImagePartsFromMessage(message);
    if (!content && imagePayload.parts.length === 0) {
      return;
    }

    try {
      if (controlChannelId && message.channelId === controlChannelId) {
        if (!controlSessionId) {
          await enqueueChannelMessage(message.channel, "Control session is not ready yet.");
          return;
        }

        const controlState = stateStore.get(controlChannelId);
        controlState.channelMode = "control";
        controlState.watchEnabled = true;
        controlState.selectedSessionId = controlSessionId;

        const directTool = detectDirectControlTool(content);
        if (directTool) {
          const result = await executeBridgeToolCall(directTool, message.channel, controlState);
          await enqueueChannelMessage(message.channel, result);
          return;
        }

        const controlContextText = await buildUserContextTextFromMessage(
          message,
          content,
          imagePayload.parts.length,
          rolePolicyCache
        );
        const controlPromptParts = [
          {
            type: "text",
            text: controlContextText
          },
          ...imagePayload.parts
        ];

        await api.promptAsyncParts(controlSessionId, controlPromptParts, {
          system: buildControlSystemPrompt()
        });
        const queuedText = imagePayload.parts.length > 0
          ? `Queued prompt on ${controlSessionId} with ${imagePayload.parts.length} image(s).`
          : `Queued prompt on ${controlSessionId}.`;
        await enqueueChannelMessage(message.channel, queuedText);
        for (const warning of imagePayload.skipped) {
          await enqueueChannelMessage(message.channel, warning);
        }
        controlState.askStreamUntilBySession[controlSessionId] = Date.now() + config.askFollowupTimeoutMs;
        return;
      }

      const sessionId = managedSessionByChannelId.get(message.channelId) || "";
      if (!sessionId) {
        return;
      }

      const state = stateStore.get(message.channelId);
      state.channelMode = "session";
      state.selectedSessionId = sessionId;

      if (!state.watchEnabled) {
        await enqueueChannelMessage(
          message.channel,
          [
            `This subchannel is inactive for ${sessionId}.`,
            "Run /activate to reload this session, catch up transcript, and enable live streaming."
          ].join("\n")
        );
        return;
      }

      const sessionContextText = await buildUserContextTextFromMessage(
        message,
        content,
        imagePayload.parts.length,
        rolePolicyCache
      );
      const sessionPromptParts = [
        {
          type: "text",
          text: sessionContextText
        },
        ...imagePayload.parts
      ];

      await api.promptAsyncParts(sessionId, sessionPromptParts);
      const queuedText = imagePayload.parts.length > 0
        ? `Queued prompt on ${sessionId} with ${imagePayload.parts.length} image(s).`
        : `Queued prompt on ${sessionId}.`;
      await enqueueChannelMessage(message.channel, queuedText);
      for (const warning of imagePayload.skipped) {
        await enqueueChannelMessage(message.channel, warning);
      }
      state.askStreamUntilBySession[sessionId] = Date.now() + config.askFollowupTimeoutMs;
    } catch (error) {
      logWarn(`Message handler error: ${error.message}`);
      await enqueueChannelMessage(message.channel, `Request failed: ${error.message}`);
    }
  });

  api.subscribeEvents({
    onEvent: async ({ event, payload }) => {
      try {
        const type = (payload && typeof payload === "object" && payload.type) ? payload.type : (event || "");
        const sessionId = extractSessionId(payload);
        if (!sessionId) {
          return;
        }

        if (type === "session.status") {
          const status = payload.properties?.status;
          await forEachWatchedChannel(sessionId, async (channelId, state) => {
            if (managedSessionByChannelId.has(channelId) && status?.type !== "retry") {
              return;
            }

            const statusText = statusToText(status);
            if (state.sessionStatusBySession[sessionId] === statusText) {
              return;
            }
            state.sessionStatusBySession[sessionId] = statusText;

            const channel = await client.channels.fetch(channelId).catch(() => null);
            if (channel && channel.isTextBased()) {
              await enqueueChannelMessage(channel, `Status ${sessionId}: ${statusText}`);
            }
          });
          return;
        }

        if (type === "session.error") {
          const err = payload.properties?.error?.message || payload.properties?.error?.name || "unknown error";
          await forEachWatchedChannel(sessionId, async (channelId) => {
            const channel = await client.channels.fetch(channelId).catch(() => null);
            if (channel && channel.isTextBased()) {
              await enqueueChannelMessage(channel, `Error ${sessionId}: ${compact(err, 1400)}`);
            }
          });
          return;
        }

        if (type === "permission.asked") {
          const request = payload.properties || {};
          const requestId = String(request.id || "");
          if (!requestId) {
            return;
          }

          pendingPermissionByRequestId.set(requestId, request);

          await forEachWatchedChannel(sessionId, async (channelId) => {
            const channel = await client.channels.fetch(channelId).catch(() => null);
            if (!channel || !channel.isTextBased()) {
              return;
            }

            const announcedKey = `${channelId}:${requestId}`;
            if (announcedPermissionByChannelRequest.has(announcedKey)) {
              return;
            }
            announcedPermissionByChannelRequest.add(announcedKey);

            await enqueueChannelPayload(channel, {
              content: buildPermissionPromptText(request),
              components: [
                new ActionRowBuilder().addComponents(
                  new ButtonBuilder()
                    .setCustomId(`${PERM_BUTTON_PREFIX}${requestId}:once`)
                    .setLabel("Allow once")
                    .setStyle(ButtonStyle.Primary),
                  new ButtonBuilder()
                    .setCustomId(`${PERM_BUTTON_PREFIX}${requestId}:always`)
                    .setLabel("Allow always")
                    .setStyle(ButtonStyle.Secondary),
                  new ButtonBuilder()
                    .setCustomId(`${PERM_BUTTON_PREFIX}${requestId}:reject`)
                    .setLabel("Deny")
                    .setStyle(ButtonStyle.Danger)
                )
              ]
            });
          });
          return;
        }

        if (type === "permission.replied") {
          const requestId = String(payload.properties?.requestID || "");
          if (!requestId) {
            return;
          }

          pendingPermissionByRequestId.delete(requestId);
          clearAnnouncedRequest(announcedPermissionByChannelRequest, requestId);
          return;
        }

        if (type === "question.asked") {
          const request = payload.properties || {};
          const requestId = String(request.id || "");
          if (!requestId) {
            return;
          }

          pendingQuestionByRequestId.set(requestId, request);

          await forEachWatchedChannel(sessionId, async (channelId) => {
            const channel = await client.channels.fetch(channelId).catch(() => null);
            if (!channel || !channel.isTextBased()) {
              return;
            }

            const announcedKey = `${channelId}:${requestId}`;
            if (announcedQuestionByChannelRequest.has(announcedKey)) {
              return;
            }
            announcedQuestionByChannelRequest.add(announcedKey);

            if (canUseInteractiveQuestion(request)) {
              const q = request.questions[0];
              const options = buildDiscordSelectOptions(q.options, false);

              await enqueueChannelPayload(channel, {
                content: buildQuestionPromptText(request),
                components: [
                  new ActionRowBuilder().addComponents(
                    new StringSelectMenuBuilder()
                      .setCustomId(`${QUESTION_SELECT_PREFIX}${requestId}`)
                      .setPlaceholder("Select one answer")
                      .addOptions(options)
                  ),
                  new ActionRowBuilder().addComponents(
                    new ButtonBuilder()
                      .setCustomId(`${QUESTION_CUSTOM_PREFIX}${requestId}`)
                      .setLabel("Type custom")
                      .setStyle(ButtonStyle.Secondary),
                    new ButtonBuilder()
                      .setCustomId(`${QUESTION_REJECT_PREFIX}${requestId}`)
                      .setLabel("Dismiss")
                      .setStyle(ButtonStyle.Danger)
                  )
                ]
              });
              return;
            }

            if (canUseMultiQuestionMenus(request)) {
              const questions = Array.isArray(request.questions) ? request.questions : [];
              const selectRows = questions.map((q, idx) => {
                const opts = buildDiscordSelectOptions(Array.isArray(q.options) ? q.options : [], true);
                const menu = new StringSelectMenuBuilder()
                  .setCustomId(`${QUESTION_MULTI_SELECT_PREFIX}${requestId}:${idx}`)
                  .setPlaceholder(compact(String(q.question || `Question ${idx + 1}`), 100))
                  .addOptions(opts);
                if (q.multiple === true) {
                  const max = Math.max(1, Math.min(25, opts.length));
                  menu.setMinValues(1).setMaxValues(max);
                }
                return new ActionRowBuilder().addComponents(menu);
              });

              multiQuestionDraftByRequestId.set(requestId, {
                answers: [],
                updatedAt: Date.now()
              });

              await enqueueChannelPayload(channel, {
                content: buildQuestionPromptText(request),
                components: [
                  ...selectRows,
                  new ActionRowBuilder().addComponents(
                    new ButtonBuilder()
                      .setCustomId(`${QUESTION_MULTI_SUBMIT_PREFIX}${requestId}`)
                      .setLabel("Submit answers")
                      .setStyle(ButtonStyle.Primary),
                    new ButtonBuilder()
                      .setCustomId(`${QUESTION_REJECT_PREFIX}${requestId}`)
                      .setLabel("Dismiss")
                      .setStyle(ButtonStyle.Danger)
                  )
                ]
              });
              return;
            }

            await enqueueChannelMessage(channel, buildQuestionPromptText(request));
          });
          return;
        }

        if (type === "question.replied" || type === "question.rejected") {
          const requestId = String(payload.properties?.requestID || "");
          if (!requestId) {
            return;
          }

          pendingQuestionByRequestId.delete(requestId);
          multiQuestionDraftByRequestId.delete(requestId);
          clearCustomQuestionTokens(multiQuestionCustomByToken, requestId);
          clearAnnouncedRequest(announcedQuestionByChannelRequest, requestId);
          return;
        }

        if (type === "message.part.updated") {
          const part = payload.properties?.part;
          if (!part || !part.id) {
            return;
          }

          markSessionActivity(sessionId);

          partTypeBySessionPart.set(`${sessionId}:${part.id}`, part.type);

          if (part.type !== "tool" && part.type !== "subtask" && part.type !== "agent") {
            return;
          }

          await forEachWatchedChannel(sessionId, async (channelId) => {
            const channel = await client.channels.fetch(channelId).catch(() => null);
            if (!channel || !channel.isTextBased()) {
              return;
            }

            const partKey = `${channelId}:${sessionId}:${part.id}`;

            if (part.type === "tool") {
              const toolSig = [
                part?.state?.status || "",
                part?.state?.title || "",
                part?.state?.error || ""
              ].join("|");
              if (toolStatusByChannelSessionPart.get(partKey) === toolSig) {
                return;
              }
              toolStatusByChannelSessionPart.set(partKey, toolSig);

              const line = summarizeToolUpdatePart(part);
              if (line) {
                await enqueueChannelMessage(channel, line);
              }
              return;
            }

            if (subagentDeliveredByChannelSessionPart.has(partKey)) {
              return;
            }
            subagentDeliveredByChannelSessionPart.add(partKey);

            const line = summarizeSubagentPart(part);
            if (line) {
              await enqueueChannelMessage(channel, line);
            }
          });
          return;
        }

        if (type === "message.part.delta") {
          const partId = payload.properties?.partID;
          const field = payload.properties?.field;
          const delta = payload.properties?.delta;

          if (!partId || field !== "text") {
            return;
          }

          const partType = partTypeBySessionPart.get(`${sessionId}:${partId}`);
          if (partType !== "reasoning") {
            return;
          }

          markSessionActivity(sessionId);

          await forEachWatchedChannel(sessionId, async (channelId) => {
            queueReasoningDelta(channelId, sessionId, delta);
          });
          return;
        }

        if (type === "message.updated") {
          const info = payload.properties?.info || {};
          if (info.role !== "assistant" || info.finish !== "stop") {
            return;
          }

          await getRolePermissionPolicy(rolePolicyCache, false);

          const stopMessageId = info.id || "";
          if (!stopMessageId) {
            return;
          }

          markSessionActivity(sessionId);

          await forEachWatchedChannel(sessionId, async (channelId, state) => {
            if (state.lastDeliveredStopMessageIdBySession[sessionId] === stopMessageId) {
              return;
            }

            scheduleAssistantStopDelivery(channelId, state, sessionId, stopMessageId);
          });
        }
      } catch (error) {
        logError(`Event handler error: ${error.message}`);
      }
    },
    onError: (error) => {
      logWarn(`Event stream error: ${error.message}`);
    }
  });

  await client.login(config.discordToken);

  const shutdown = async (signalName) => {
    logInfo(`Received ${signalName}, shutting down.`);
    await client.destroy();
    process.exit(0);
  };

  process.on("SIGINT", () => {
    shutdown("SIGINT").catch(() => process.exit(0));
  });
  process.on("SIGTERM", () => {
    shutdown("SIGTERM").catch(() => process.exit(0));
  });
}

process.on("unhandledRejection", (reason) => {
  logError(`Unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`);
});

process.on("uncaughtException", (error) => {
  logError(`Uncaught exception: ${error.message}`, error);
});

main().catch((error) => {
  logError(`Fatal startup error: ${error.message}`, error);
  process.exit(1);
});
