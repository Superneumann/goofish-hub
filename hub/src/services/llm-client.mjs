const DEFAULT_TIMEOUT_MS = 8000;

function readText(value) {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function readTimeout(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_TIMEOUT_MS;
  }
  return Math.floor(parsed);
}

function buildEndpoint(baseUrl) {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (trimmed.endsWith("/chat/completions")) {
    return trimmed;
  }
  return `${trimmed}/chat/completions`;
}

function createClientError(code, message, extra) {
  const error = new Error(message);
  error.code = code;
  if (extra && typeof extra === "object") {
    Object.assign(error, extra);
  }
  return error;
}

function sanitize(message, secrets) {
  let output = String(message);
  for (const secret of secrets) {
    if (typeof secret === "string" && secret !== "") {
      output = output.split(secret).join("[redacted]");
    }
  }
  return output;
}

function normalizeMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw createClientError("LLM_INVALID_RESPONSE", "messages must be a non-empty array");
  }
  return messages.map((entry) => {
    if (!entry || typeof entry !== "object") {
      throw createClientError("LLM_INVALID_RESPONSE", "message entry must be an object");
    }
    const role = readText(entry.role);
    const content = entry.content;
    if (!role) {
      throw createClientError("LLM_INVALID_RESPONSE", "message role is required");
    }
    if (typeof content !== "string" && !Array.isArray(content)) {
      throw createClientError("LLM_INVALID_RESPONSE", "message content must be a string or array");
    }
    return { role, content };
  });
}

function extractText(payload) {
  if (!payload || typeof payload !== "object") {
    return null;
  }
  const choices = payload.choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    return null;
  }
  const first = choices[0];
  if (!first || typeof first !== "object") {
    return null;
  }
  const message = first.message;
  if (message && typeof message === "object" && typeof message.content === "string") {
    return message.content;
  }
  if (typeof first.text === "string") {
    return first.text;
  }
  return null;
}

export function createOpenAiCompatibleClient(options = {}) {
  const source = options && typeof options === "object" ? options : {};
  const baseUrl = readText(source.baseUrl);
  const apiKey = readText(source.apiKey);
  const model = readText(source.model) || "default";
  const timeoutMs = readTimeout(source.timeoutMs);
  const fetchImpl = typeof source.fetchImpl === "function" ? source.fetchImpl : fetch;

  function isConfigured() {
    return Boolean(baseUrl && apiKey);
  }

  async function completeChat(request = {}) {
    if (!isConfigured()) {
      throw createClientError("LLM_NOT_CONFIGURED", "LLM client is not configured");
    }

    const input = request && typeof request === "object" ? request : {};
    const messages = normalizeMessages(input.messages);
    const body = { model, messages };

    if (typeof input.temperature === "number" && Number.isFinite(input.temperature)) {
      body.temperature = input.temperature;
    }
    if (typeof input.maxTokens === "number" && Number.isFinite(input.maxTokens) && input.maxTokens > 0) {
      body.max_tokens = Math.floor(input.maxTokens);
    }
    if (input.responseFormat !== undefined && input.responseFormat !== null) {
      body.response_format = input.responseFormat;
    }

    const endpoint = buildEndpoint(baseUrl);
    const secrets = [apiKey];
    let response;

    try {
      response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const name = error && typeof error === "object" ? error.name : "";
      if (name === "TimeoutError" || name === "AbortError") {
        throw createClientError("LLM_TIMEOUT", `LLM request timed out after ${timeoutMs}ms`);
      }
      throw createClientError(
        "LLM_HTTP_ERROR",
        sanitize(`LLM request failed: ${error && error.message ? error.message : "network error"}`, secrets),
      );
    }

    if (!response || typeof response.ok !== "boolean") {
      throw createClientError("LLM_INVALID_RESPONSE", "LLM response is missing");
    }

    if (!response.ok) {
      throw createClientError("LLM_HTTP_ERROR", `LLM request failed with status ${response.status}`, {
        status: response.status,
      });
    }

    let raw;
    try {
      raw = await response.text();
    } catch (error) {
      throw createClientError(
        "LLM_INVALID_RESPONSE",
        sanitize(`LLM response unreadable: ${error && error.message ? error.message : "unknown"}`, secrets),
      );
    }

    let payload;
    try {
      payload = JSON.parse(raw);
    } catch (error) {
      void error;
      throw createClientError("LLM_INVALID_RESPONSE", "LLM response is not valid JSON");
    }

    const text = extractText(payload);
    if (typeof text !== "string" || text.trim() === "") {
      throw createClientError("LLM_INVALID_RESPONSE", "LLM response content is empty");
    }

    const result = {
      text,
      model: readText(payload.model) || model,
    };

    if (payload.usage && typeof payload.usage === "object") {
      result.usage = payload.usage;
    }

    return result;
  }

  return {
    isConfigured,
    completeChat,
  };
}

export { DEFAULT_TIMEOUT_MS };
