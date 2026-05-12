const { SlashCommandBuilder } = require("discord.js");

function formatTimestamp(epochMs) {
  if (!epochMs) {
    return "-";
  }
  return new Date(epochMs).toLocaleString();
}

function compact(text, maxLen) {
  if (!text) {
    return "";
  }
  if (text.length <= maxLen) {
    return text;
  }
  return `${text.slice(0, maxLen - 1)}...`;
}

function statusToText(status) {
  if (!status || typeof status !== "object") {
    return "unknown";
  }
  if (status.type === "retry") {
    return `retry (attempt ${status.attempt}, next ${new Date(status.next).toLocaleTimeString()})`;
  }
  if (status.type === "busy") {
    return "busy";
  }
  if (status.type === "idle") {
    return "idle";
  }
  return status.type || "unknown";
}

function parseQuestionAnswersJson(raw) {
  let parsed;
  try {
    parsed = JSON.parse(String(raw || ""));
  } catch {
    return { answers: [], error: "Invalid JSON. Expected format: [[\"A\"],[\"B\",\"C\"]]" };
  }

  if (!Array.isArray(parsed)) {
    return { answers: [], error: "Answers must be an array." };
  }

  const answers = [];
  for (const group of parsed) {
    if (!Array.isArray(group)) {
      return { answers: [], error: "Each answer item must be an array of strings." };
    }
    const clean = [];
    for (const value of group) {
      if (typeof value !== "string") {
        return { answers: [], error: "Each answer value must be a string." };
      }
      const trimmed = value.trim();
      if (!trimmed) {
        continue;
      }
      clean.push(trimmed);
    }
    answers.push(clean);
  }

  return { answers, error: "" };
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

function resolveSessionReference(rawRef, state) {
  if (!rawRef) {
    return { sessionId: "", error: "missing" };
  }

  const indexRef = parseSessionIndexRef(rawRef);
  if (indexRef !== null) {
    const index = indexRef - 1;
    const mapped = state.lastListedSessionIds[index] || "";
    if (!mapped) {
      return { sessionId: "", error: "index_not_found" };
    }
    return { sessionId: mapped, error: "" };
  }

  return { sessionId: rawRef, error: "" };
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

function commandBuilders() {
  return [
    new SlashCommandBuilder().setName("help").setDescription("Show bridge commands"),
    new SlashCommandBuilder()
      .setName("sessions")
      .setDescription("List sessions")
      .addStringOption((option) =>
        option
          .setName("mode")
          .setDescription("Filter mode")
          .addChoices(
            { name: "all", value: "all" },
            { name: "running", value: "running" },
            { name: "hot", value: "hot" }
          )
      )
      .addIntegerOption((option) => option.setName("limit").setDescription("Max rows for all mode (1-30)"))
      .addIntegerOption((option) => option.setName("minutes").setDescription("Minutes for hot mode (1-240)")),
    new SlashCommandBuilder()
      .setName("use")
      .setDescription("Bind this channel to a session")
      .addStringOption((option) => option.setName("session").setDescription("Session id or [n] from /sessions").setRequired(true)),
    new SlashCommandBuilder()
      .setName("launch_new_session")
      .setDescription("Create and bind a new session in another directory")
      .addStringOption((option) => option.setName("directory").setDescription("Absolute target directory").setRequired(true))
      .addStringOption((option) => option.setName("title").setDescription("Optional session title")),
    new SlashCommandBuilder().setName("status").setDescription("Show selected session status"),
    new SlashCommandBuilder()
      .setName("watch")
      .setDescription("Toggle watch updates for selected session")
      .addStringOption((option) =>
        option
          .setName("mode")
          .setDescription("on or off")
          .setRequired(true)
          .addChoices(
            { name: "on", value: "on" },
            { name: "off", value: "off" }
          )
      ),
    new SlashCommandBuilder().setName("interrupt").setDescription("Abort selected session"),
    new SlashCommandBuilder().setName("stopall").setDescription("Stop bridge and managed OpenCode server"),
    new SlashCommandBuilder().setName("activate").setDescription("Reload this subchannel session, catch up transcript, and stream live"),
    new SlashCommandBuilder().setName("deactivate").setDescription("Reload+pause this subchannel session (stop local streaming)"),
    new SlashCommandBuilder().setName("pending").setDescription("List pending permissions and questions for selected session"),
    new SlashCommandBuilder()
      .setName("perm")
      .setDescription("Reply to a pending permission request")
      .addStringOption((option) => option.setName("request_id").setDescription("Permission request id").setRequired(true))
      .addStringOption((option) =>
        option
          .setName("decision")
          .setDescription("Permission decision")
          .setRequired(true)
          .addChoices(
            { name: "once", value: "once" },
            { name: "always", value: "always" },
            { name: "reject", value: "reject" }
          )
      )
      .addStringOption((option) => option.setName("message").setDescription("Optional reject guidance message")),
    new SlashCommandBuilder()
      .setName("question_reply")
      .setDescription("Reply to a pending question request")
      .addStringOption((option) => option.setName("request_id").setDescription("Question request id").setRequired(true))
      .addStringOption((option) =>
        option
          .setName("answers_json")
          .setDescription("JSON array of answers, ex: [[\"A\"],[\"B\"]]")
          .setRequired(true)
      ),
    new SlashCommandBuilder()
      .setName("question_reject")
      .setDescription("Reject a pending question request")
      .addStringOption((option) => option.setName("request_id").setDescription("Question request id").setRequired(true)),
    new SlashCommandBuilder()
      .setName("ask")
      .setDescription("Queue prompt on selected session")
      .addStringOption((option) => option.setName("prompt").setDescription("Prompt to send").setRequired(true)),
    new SlashCommandBuilder()
      .setName("tail")
      .setDescription("Show latest assistant entries")
      .addIntegerOption((option) => option.setName("count").setDescription("How many entries (1-20)"))
  ];
}

function helpText() {
  return [
    "OpenCode Discord Bridge",
    "Commands:",
    "- /help",
    "- /sessions [mode] [limit] [minutes]",
    "- /use <session|[n]>",
    "- /launch_new_session <directory> [title]",
    "- /status",
    "- /watch on|off",
    "- /activate",
    "- /pending",
    "- /perm <request_id> <decision> [message]",
    "- /question_reply <request_id> <answers_json>",
    "- /question_reject <request_id>",
    "- /interrupt",
    "- /stopall",
    "- /deactivate",
    "- /ask <prompt>",
    "- /tail [count]"
  ].join("\n");
}

async function handleSlashCommand(input) {
  const {
    interaction,
    config,
    stateStore,
    api
  } = input;

  const state = stateStore.get(interaction.channelId);
  const now = Date.now();
  if (now - state.lastCommandAt < config.commandCooldownMs) {
    return "Rate limited: wait a moment and retry.";
  }
  state.lastCommandAt = now;

  const cmd = interaction.commandName;

  if (cmd === "help") {
    return helpText();
  }

  if (cmd === "sessions") {
    const mode = interaction.options.getString("mode") || "all";

    if (mode === "running") {
      const sessions = await api.listSessions();
      const statusMap = await api.getStatusMap();
      const rows = sessions
        .filter((session) => {
          const status = statusMap[session.id];
          return status && status.type && status.type !== "idle";
        })
        .sort((a, b) => (b?.time?.updated || 0) - (a?.time?.updated || 0));

      state.lastListedSessionIds = rows.map((session) => session.id);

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
      lines.push("Tip: use /use session:[n] to bind quickly.");
      return lines.join("\n");
    }

    if (mode === "hot") {
      const minutes = Math.max(1, Math.min(240, interaction.options.getInteger("minutes") || 30));
      const threshold = Date.now() - minutes * 60 * 1000;
      const sessions = await api.listSessions();
      const rows = sessions
        .filter((session) => (session?.time?.updated || 0) >= threshold)
        .sort((a, b) => (b?.time?.updated || 0) - (a?.time?.updated || 0));

      state.lastListedSessionIds = rows.map((session) => session.id);

      if (rows.length === 0) {
        return `No sessions updated in last ${minutes} minutes.`;
      }

      const lines = rows.map((session, index) => {
        const title = compact(session.title || "(untitled)", 58);
        const updated = formatTimestamp(session?.time?.updated);
        return `[${index + 1}] ${session.id} | ${title} | ${updated}`;
      });
      lines.push("");
      lines.push("Tip: use /use session:[n] to bind quickly.");
      return lines.join("\n");
    }

    const limit = Math.max(1, Math.min(30, interaction.options.getInteger("limit") || config.maxSessionsList));
    const sessions = await api.listSessions();
    sessions.sort((a, b) => (b?.time?.updated || 0) - (a?.time?.updated || 0));
    const rows = sessions.slice(0, limit);
    state.lastListedSessionIds = rows.map((session) => session.id);

    if (rows.length === 0) {
      return "No sessions found.";
    }

    const lines = rows.map((session, index) => {
      const title = compact(session.title || "(untitled)", 58);
      const updated = formatTimestamp(session?.time?.updated);
      return `[${index + 1}] ${session.id} | ${title} | ${updated}`;
    });
    lines.push("");
    lines.push("Tip: use /use session:[n] to bind quickly.");
    return lines.join("\n");
  }

  if (cmd === "use") {
    const rawRef = interaction.options.getString("session", true).trim();
    const resolved = resolveSessionReference(rawRef, state);
    if (resolved.error === "missing") {
      return "Usage: /use session:<session_id|[n]>";
    }
    if (resolved.error === "index_not_found") {
      return "Unknown index. Run /sessions first, then use [n].";
    }
    state.selectedSessionId = resolved.sessionId;
    return `Selected session: ${resolved.sessionId}`;
  }

  if (cmd === "launch_new_session") {
    return "Use /launch_new_session from control center. The bridge will create the external session, create/reuse the correct directory category, and bind the new channel.";
  }

  if (cmd === "status") {
    if (!state.selectedSessionId) {
      return "No session selected. Use /use first.";
    }
    const status = await api.getSessionStatus(state.selectedSessionId);
    return `Session ${state.selectedSessionId}: ${statusToText(status)}`;
  }

  if (cmd === "watch") {
    const mode = interaction.options.getString("mode", true);
    if (!state.selectedSessionId) {
      return "No session selected. Use /use first.";
    }
    state.watchEnabled = mode === "on";
    return `Watch ${state.watchEnabled ? "enabled" : "disabled"} for ${state.selectedSessionId}`;
  }

  if (cmd === "interrupt") {
    if (!state.selectedSessionId) {
      return "No session selected. Use /use first.";
    }
    await api.abortSession(state.selectedSessionId);
    return `Interrupt requested for ${state.selectedSessionId}`;
  }

  if (cmd === "activate") {
    return "Use /activate inside a launched subchannel to reload the mapped session, catch up transcript, and enable live streaming.";
  }

  if (cmd === "deactivate") {
    return "Use /deactivate inside a launched subchannel to reload+pause this mapped session (mapping is kept).";
  }

  if (cmd === "stopall") {
    return "Use /stopall from control center to stop bridge + managed OpenCode server.";
  }

  if (cmd === "pending") {
    if (!state.selectedSessionId) {
      return "No session selected. Use /use first.";
    }

    const permissions = await api.listPendingPermissions();
    const questions = await api.listPendingQuestions();

    const p = permissions.filter((row) => row?.sessionID === state.selectedSessionId);
    const q = questions.filter((row) => row?.sessionID === state.selectedSessionId);

    if (p.length === 0 && q.length === 0) {
      return `No pending permission/question requests for ${state.selectedSessionId}.`;
    }

    const lines = [];
    lines.push(`Pending for ${state.selectedSessionId}:`);

    if (p.length > 0) {
      lines.push("");
      lines.push("Permissions:");
      for (const row of p) {
        const patterns = Array.isArray(row.patterns) ? row.patterns.join(", ") : "";
        lines.push(`- ${row.id} | ${row.permission}${patterns ? ` | ${patterns}` : ""}`);
      }
    }

    if (q.length > 0) {
      lines.push("");
      lines.push("Questions:");
      for (const row of q) {
        const first = Array.isArray(row.questions) && row.questions[0] ? row.questions[0].question : "question";
        lines.push(`- ${row.id} | ${compact(first, 120)}`);
      }
    }

    return lines.join("\n");
  }

  if (cmd === "perm") {
    const requestId = interaction.options.getString("request_id", true).trim();
    const decision = interaction.options.getString("decision", true);
    const message = (interaction.options.getString("message") || "").trim();

    if (!requestId) {
      return "Usage: /perm request_id:<id> decision:once|always|reject [message:<text>]";
    }

    await api.replyPermission(requestId, decision, message || undefined);
    return `Permission ${requestId}: replied \`${decision}\`.`;
  }

  if (cmd === "question_reply") {
    const requestId = interaction.options.getString("request_id", true).trim();
    const raw = interaction.options.getString("answers_json", true);

    if (!requestId) {
      return "Usage: /question_reply request_id:<id> answers_json:[[\"A\"]]";
    }

    const parsed = parseQuestionAnswersJson(raw);
    if (parsed.error) {
      return parsed.error;
    }

    await api.replyQuestion(requestId, parsed.answers);
    return `Question ${requestId}: reply submitted.`;
  }

  if (cmd === "question_reject") {
    const requestId = interaction.options.getString("request_id", true).trim();
    if (!requestId) {
      return "Usage: /question_reject request_id:<id>";
    }

    await api.rejectQuestion(requestId);
    return `Question ${requestId}: rejected.`;
  }

  if (cmd === "ask") {
    if (!state.selectedSessionId) {
      return "No session selected. Use /use first.";
    }
    const prompt = interaction.options.getString("prompt", true).trim();
    if (!prompt) {
      return "Usage: /ask prompt:<message>";
    }
    await api.promptAsync(state.selectedSessionId, prompt);
    state.askStreamUntilBySession[state.selectedSessionId] = Date.now() + config.askFollowupTimeoutMs;
    return `Queued prompt on ${state.selectedSessionId}.`;
  }

  if (cmd === "tail") {
    if (!state.selectedSessionId) {
      return "No session selected. Use /use first.";
    }
    const count = Math.max(1, Math.min(20, interaction.options.getInteger("count") || config.defaultTailCount));
    const rows = await api.listMessages(state.selectedSessionId, 120);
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

  return `Unknown command: ${cmd}`;
}

module.exports = {
  commandBuilders,
  handleSlashCommand,
  compact,
  statusToText
};
