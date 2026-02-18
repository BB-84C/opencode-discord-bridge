const { setTimeout: delay } = require("timers/promises");

function toBasicAuth(username, password) {
  return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
}

function parseEventPayload(dataLines) {
  if (!dataLines || dataLines.length === 0) {
    return null;
  }
  const raw = dataLines.join("\n");
  try {
    return JSON.parse(raw);
  } catch {
    return { type: "unknown", raw };
  }
}

class OpencodeApi {
  constructor(config) {
    this.baseUrl = config.opencodeBaseUrl;
    this.basicUser = config.opencodeBasicUser;
    this.password = config.opencodePassword;
    this.reconnectBaseMs = config.eventReconnectBaseMs;
    this.reconnectMaxMs = config.eventReconnectMaxMs;
  }

  buildHeaders(extra) {
    const headers = {
      Accept: "application/json",
      ...extra
    };
    if (this.password) {
      headers.Authorization = toBasicAuth(this.basicUser, this.password);
    }
    return headers;
  }

  async request(path, options = {}) {
    const method = options.method || "GET";
    const timeoutMs = options.timeoutMs || 15000;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: this.buildHeaders({
          "Content-Type": "application/json"
        }),
        body: options.body ? JSON.stringify(options.body) : undefined,
        signal: controller.signal
      });

      if (!response.ok) {
        const text = await response.text();
        throw new Error(`OpenCode API ${method} ${path} failed (${response.status}): ${text}`);
      }

      if (response.status === 204) {
        return null;
      }
      return response.json();
    } finally {
      clearTimeout(timeout);
    }
  }

  async listSessions() {
    const rows = await this.request("/session");
    return Array.isArray(rows) ? rows : [];
  }

  async createSession(options = {}) {
    const body = {};
    if (options.title) {
      body.title = options.title;
    }
    if (options.parentID) {
      body.parentID = options.parentID;
    }
    return this.request("/session", {
      method: "POST",
      body
    });
  }

  async getStatusMap() {
    const statusMap = await this.request("/session/status");
    return statusMap || {};
  }

  async getSession(sessionId) {
    const encodedSession = encodeURIComponent(sessionId);
    return this.request(`/session/${encodedSession}`);
  }

  async getSessionStatus(sessionId) {
    const all = await this.getStatusMap();
    return all[sessionId] || { type: "unknown" };
  }

  async listMessages(sessionId, limit) {
    const encodedSession = encodeURIComponent(sessionId);
    const encodedLimit = encodeURIComponent(String(limit));
    const rows = await this.request(`/session/${encodedSession}/message?limit=${encodedLimit}`);
    return Array.isArray(rows) ? rows : [];
  }

  async promptAsync(sessionId, text, options = {}) {
    return this.promptAsyncParts(
      sessionId,
      [
        {
          type: "text",
          text
        }
      ],
      options
    );
  }

  async promptAsyncParts(sessionId, parts, options = {}) {
    const encodedSession = encodeURIComponent(sessionId);
    const payload = {
      parts: Array.isArray(parts) ? parts : []
    };

    if (options.system) {
      payload.system = String(options.system);
    }
    if (options.agent) {
      payload.agent = String(options.agent);
    }
    if (options.noReply === true) {
      payload.noReply = true;
    }

    await this.request(`/session/${encodedSession}/prompt_async`, {
      method: "POST",
      body: payload
    });
  }

  async abortSession(sessionId) {
    const encodedSession = encodeURIComponent(sessionId);
    return this.request(`/session/${encodedSession}/abort`, {
      method: "POST"
    });
  }

  async listPendingPermissions() {
    const rows = await this.request("/permission");
    return Array.isArray(rows) ? rows : [];
  }

  async replyPermission(requestId, reply, message) {
    const encodedRequest = encodeURIComponent(requestId);
    const body = {
      reply
    };
    if (message) {
      body.message = String(message);
    }
    return this.request(`/permission/${encodedRequest}/reply`, {
      method: "POST",
      body
    });
  }

  async listPendingQuestions() {
    const rows = await this.request("/question");
    return Array.isArray(rows) ? rows : [];
  }

  async replyQuestion(requestId, answers) {
    const encodedRequest = encodeURIComponent(requestId);
    return this.request(`/question/${encodedRequest}/reply`, {
      method: "POST",
      body: {
        answers: Array.isArray(answers) ? answers : []
      }
    });
  }

  async rejectQuestion(requestId) {
    const encodedRequest = encodeURIComponent(requestId);
    return this.request(`/question/${encodedRequest}/reject`, {
      method: "POST"
    });
  }

  subscribeEvents({ onEvent, onError, signal }) {
    const controller = new AbortController();
    let backoffMs = this.reconnectBaseMs;

    if (signal) {
      signal.addEventListener("abort", () => controller.abort(), { once: true });
    }

    const run = async () => {
      while (!controller.signal.aborted) {
        try {
          await this.readEventStream(controller.signal, onEvent);
          backoffMs = this.reconnectBaseMs;
        } catch (error) {
          if (controller.signal.aborted) {
            break;
          }
          if (onError) {
            onError(error);
          }
          await delay(backoffMs);
          backoffMs = Math.min(backoffMs * 2, this.reconnectMaxMs);
        }
      }
    };

    run().catch((error) => {
      if (!controller.signal.aborted && onError) {
        onError(error);
      }
    });

    return () => {
      controller.abort();
    };
  }

  async readEventStream(signal, onEvent) {
    const response = await fetch(`${this.baseUrl}/event`, {
      method: "GET",
      headers: this.buildHeaders({
        Accept: "text/event-stream"
      }),
      signal
    });

    if (!response.ok || !response.body) {
      const text = await response.text();
      throw new Error(`Event stream failed (${response.status}): ${text}`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let eventName = "message";
    let dataLines = [];

    const flush = () => {
      const payload = parseEventPayload(dataLines);
      if (payload) {
        onEvent({
          event: eventName,
          payload
        });
      }
      eventName = "message";
      dataLines = [];
    };

    while (!signal.aborted) {
      const chunk = await reader.read();
      if (chunk.done) {
        break;
      }

      buffer += decoder.decode(chunk.value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || "";

      for (const line of lines) {
        if (!line) {
          flush();
          continue;
        }
        if (line.startsWith(":")) {
          continue;
        }
        if (line.startsWith("event:")) {
          eventName = line.slice(6).trim() || "message";
          continue;
        }
        if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }
    }

    if (dataLines.length > 0) {
      flush();
    }
  }
}

module.exports = {
  OpencodeApi
};
