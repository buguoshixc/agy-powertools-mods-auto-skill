import { StringDecoder } from "node:string_decoder";
import { PLUGIN_ID, PLUGIN_VERSION } from "../shared/constants.js";

export const MCP_PROTOCOL_VERSION = "2024-11-05";
export const MCP_SUPPORTED_PROTOCOL_VERSIONS = ["2024-11-05", "2025-03-26"] as const;

export const MCP_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const;

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcSuccessResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  error: JsonRpcErrorObject;
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

export class McpRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "McpRpcError";
    this.code = code;
    this.data = data;
  }
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpTextContent {
  type: "text";
  text: string;
}

export interface McpToolCallResult {
  content: McpTextContent[];
  isError?: boolean;
  [key: string]: unknown;
}

export type McpToolHandler = (
  args: Record<string, unknown>,
) => McpToolCallResult | Promise<McpToolCallResult>;

export interface McpServerInfo {
  name: string;
  version: string;
}

export interface McpStdioServerOptions {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  errorOutput?: NodeJS.WritableStream;
  serverInfo?: McpServerInfo;
  instructions?: string;
  onClose?: () => void;
  /** Attach stream listeners immediately (default true). */
  autoStart?: boolean;
}

interface RegisteredTool {
  definition: McpToolDefinition;
  handler: McpToolHandler;
}

type JsonObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidJsonRpcId(value: unknown): value is JsonRpcId {
  return (
    value === null ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function typeMatches(type: string, value: unknown): boolean {
  switch (type) {
    case "object":
      return isPlainObject(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return true;
  }
}

/**
 * Minimal JSON Schema validator covering the strict subset used by MCP tool input schemas.
 * Returns null when valid, or a human-readable error string when invalid.
 */
export function validateJsonSchema(
  schema: unknown,
  value: unknown,
  path = "arguments",
): string | null {
  if (!isPlainObject(schema)) return null;

  const declaredType = schema.type;
  if (declaredType !== undefined) {
    const types = Array.isArray(declaredType)
      ? declaredType.filter((item): item is string => typeof item === "string")
      : typeof declaredType === "string"
        ? [declaredType]
        : [];
    if (types.length > 0 && !types.some((type) => typeMatches(type, value))) {
      return `${path} must be of type ${types.join(" | ")}`;
    }
  }

  if (Array.isArray(schema.enum)) {
    const allowed = schema.enum;
    const matched = allowed.some((item) => {
      if (item === value) return true;
      if (typeof item === "object" && item !== null && typeof value === "object" && value !== null) {
        try {
          return JSON.stringify(item) === JSON.stringify(value);
        } catch {
          return false;
        }
      }
      return false;
    });
    if (!matched) {
      return `${path} must be one of ${allowed.map((item) => JSON.stringify(item)).join(", ")}`;
    }
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      return `${path} must have length >= ${schema.minLength}`;
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      return `${path} must have length <= ${schema.maxLength}`;
    }
    if (typeof schema.pattern === "string") {
      try {
        if (!new RegExp(schema.pattern).test(value)) {
          return `${path} must match pattern ${schema.pattern}`;
        }
      } catch {
        // Ignore malformed patterns in schemas.
      }
    }
  }

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      return `${path} must be >= ${schema.minimum}`;
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      return `${path} must be <= ${schema.maximum}`;
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      return `${path} must contain at least ${schema.minItems} items`;
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      return `${path} must contain at most ${schema.maxItems} items`;
    }
    if (schema.items !== undefined) {
      for (let index = 0; index < value.length; index += 1) {
        const itemError = validateJsonSchema(schema.items, value[index], `${path}[${index}]`);
        if (itemError) return itemError;
      }
    }
  }

  if (isPlainObject(value)) {
    const properties = isPlainObject(schema.properties) ? schema.properties : {};
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (typeof key !== "string") continue;
        if (!Object.prototype.hasOwnProperty.call(value, key) || value[key] === undefined) {
          return `missing required property "${key}" at ${path}`;
        }
      }
    }
    for (const [key, propertyValue] of Object.entries(value)) {
      if (Object.prototype.hasOwnProperty.call(properties, key)) {
        const propertyError = validateJsonSchema(properties[key], propertyValue, `${path}.${key}`);
        if (propertyError) return propertyError;
      } else if (schema.additionalProperties === false) {
        return `unexpected property "${key}" at ${path}`;
      } else if (isPlainObject(schema.additionalProperties)) {
        const propertyError = validateJsonSchema(
          schema.additionalProperties,
          propertyValue,
          `${path}.${key}`,
        );
        if (propertyError) return propertyError;
      }
    }
  }

  return null;
}

export class McpStdioServer {
  private readonly input: NodeJS.ReadableStream;
  private readonly output: NodeJS.WritableStream;
  private readonly errorOutput: NodeJS.WritableStream;
  private readonly serverInfo: McpServerInfo;
  private readonly instructions?: string;
  private readonly tools = new Map<string, RegisteredTool>();
  private readonly closeHooks: Array<() => void> = [];
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";
  private queue: Promise<void> = Promise.resolve();
  private started = false;
  private stopped = false;
  private closeNotified = false;
  private dataListener?: (chunk: string | Buffer) => void;
  private endListener?: () => void;
  private errorListener?: (error: Error) => void;

  constructor(options: McpStdioServerOptions = {}) {
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.errorOutput = options.errorOutput ?? process.stderr;
    this.serverInfo = options.serverInfo ?? { name: PLUGIN_ID, version: PLUGIN_VERSION };
    this.instructions = options.instructions;
    if (options.onClose) this.closeHooks.push(options.onClose);
    if (options.autoStart !== false) this.start();
  }

  registerTool(definition: McpToolDefinition, handler: McpToolHandler): this {
    if (!definition.name || typeof definition.name !== "string") {
      throw new Error("Tool definition requires a non-empty name");
    }
    if (this.tools.has(definition.name)) {
      throw new Error(`Tool already registered: ${definition.name}`);
    }
    this.tools.set(definition.name, { definition, handler });
    return this;
  }

  onClose(hook: () => void): this {
    this.closeHooks.push(hook);
    if (this.closeNotified) {
      try {
        hook();
      } catch (error) {
        this.log(`close hook failed: ${errorMessage(error)}`);
      }
    }
    return this;
  }

  start(): this {
    if (this.started) return this;
    this.started = true;
    this.stopped = false;

    this.dataListener = (chunk: string | Buffer) => {
      if (this.stopped) return;
      const text = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
      if (text) this.onText(text);
    };
    this.endListener = () => {
      if (this.stopped) return;
      const tail = this.decoder.end();
      if (tail) this.onText(tail);
      if (this.buffer.length > 0) {
        const remaining = this.buffer;
        this.buffer = "";
        const line = remaining.endsWith("\r") ? remaining.slice(0, -1) : remaining;
        if (line.trim().length > 0) this.enqueueLine(line);
      }
      this.enqueueWork(async () => {
        this.notifyClose();
      });
    };
    this.errorListener = (error: Error) => {
      if (this.stopped) return;
      this.log(`input stream error: ${error.message}`);
      this.enqueueWork(async () => {
        this.notifyClose();
      });
    };

    this.input.on("data", this.dataListener);
    this.input.on("end", this.endListener);
    this.input.on("error", this.errorListener);
    return this;
  }

  stop(): void {
    if (this.stopped) {
      this.notifyClose();
      return;
    }
    this.stopped = true;
    if (this.started) {
      if (this.dataListener) this.input.removeListener("data", this.dataListener);
      if (this.endListener) this.input.removeListener("end", this.endListener);
      if (this.errorListener) this.input.removeListener("error", this.errorListener);
    }
    this.notifyClose();
  }

  waitForIdle(): Promise<void> {
    return this.queue;
  }

  private log(message: string): void {
    try {
      this.errorOutput.write(`[auto-skill-mcp] ${message}\n`);
    } catch {
      // Diagnostics must never break protocol handling.
    }
  }

  private notifyClose(): void {
    if (this.closeNotified) return;
    this.closeNotified = true;
    for (const hook of this.closeHooks) {
      try {
        hook();
      } catch (error) {
        this.log(`close hook failed: ${errorMessage(error)}`);
      }
    }
  }

  private enqueueWork(work: () => Promise<void>): Promise<void> {
    const next = this.queue.then(work, work);
    this.queue = next.catch((error) => {
      this.log(`queued work failed: ${errorMessage(error)}`);
    });
    return next;
  }

  private enqueueLine(line: string): void {
    void this.enqueueWork(() => this.processLine(line));
  }

  private onText(text: string): void {
    this.buffer += text;
    let newlineIndex = this.buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const rawLine = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line.trim().length > 0) this.enqueueLine(line);
      newlineIndex = this.buffer.indexOf("\n");
    }
  }

  private writeMessage(message: JsonRpcResponse): void {
    try {
      this.output.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      this.log(`output write failed: ${errorMessage(error)}`);
    }
  }

  private successResponse(id: JsonRpcId, result: unknown): JsonRpcSuccessResponse {
    return { jsonrpc: "2.0", id, result };
  }

  private errorResponse(
    id: JsonRpcId,
    code: number,
    message: string,
    data?: unknown,
  ): JsonRpcErrorResponse {
    const error: JsonRpcErrorObject = { code, message };
    if (data !== undefined) error.data = data;
    return { jsonrpc: "2.0", id, error };
  }

  /** Handles a single newline-delimited JSON-RPC line and writes any response. */
  async handleLine(line: string): Promise<void> {
    if (!line.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.log("failed to parse JSON-RPC message");
      this.writeMessage(
        this.errorResponse(null, MCP_ERROR_CODES.PARSE_ERROR, "Parse error"),
      );
      return;
    }
    const response = await this.handleMessage(parsed);
    if (response !== undefined) this.writeMessage(response);
  }

  private async processLine(line: string): Promise<void> {
    await this.handleLine(line);
  }

  async handleMessage(message: unknown): Promise<JsonRpcResponse | undefined> {
    if (!isPlainObject(message)) {
      return this.errorResponse(null, MCP_ERROR_CODES.INVALID_REQUEST, "Invalid Request");
    }
    const rawId = message.id;
    const hasId =
      Object.prototype.hasOwnProperty.call(message, "id") && rawId !== undefined;
    const validId = hasId && isValidJsonRpcId(rawId) ? rawId : null;
    if (hasId && !isValidJsonRpcId(rawId)) {
      return this.errorResponse(null, MCP_ERROR_CODES.INVALID_REQUEST, "Invalid Request");
    }
    if (message.jsonrpc !== "2.0") {
      return this.errorResponse(validId, MCP_ERROR_CODES.INVALID_REQUEST, "Invalid Request");
    }
    const method = message.method;
    if (typeof method !== "string" || method.length === 0) {
      return this.errorResponse(validId, MCP_ERROR_CODES.INVALID_REQUEST, "Invalid Request");
    }
    const isNotification = !hasId;
    const params = message.params;

    try {
      if (method === "initialize") {
        if (
          params !== undefined &&
          params !== null &&
          !isPlainObject(params)
        ) {
          if (isNotification) return undefined;
          return this.errorResponse(
            validId,
            MCP_ERROR_CODES.INVALID_PARAMS,
            "Invalid params: expected an object",
          );
        }
        const requestedVersion =
          isPlainObject(params) && typeof params.protocolVersion === "string"
            ? params.protocolVersion
            : undefined;
        const protocolVersion =
          requestedVersion &&
          (MCP_SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requestedVersion)
            ? requestedVersion
            : MCP_PROTOCOL_VERSION;
        const result: Record<string, unknown> = {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: this.serverInfo.name, version: this.serverInfo.version },
        };
        if (this.instructions) result.instructions = this.instructions;
        return isNotification ? undefined : this.successResponse(validId, result);
      }

      if (method === "notifications/initialized") {
        return isNotification ? undefined : this.successResponse(validId, {});
      }

      if (method.startsWith("notifications/")) {
        if (isNotification) return undefined;
        return this.errorResponse(
          validId,
          MCP_ERROR_CODES.METHOD_NOT_FOUND,
          `Method not found: ${method}`,
        );
      }

      if (method === "ping") {
        return isNotification ? undefined : this.successResponse(validId, {});
      }

      if (method === "tools/list") {
        const tools = [...this.tools.values()].map(({ definition }) => ({
          name: definition.name,
          description: definition.description,
          inputSchema: definition.inputSchema,
        }));
        return isNotification ? undefined : this.successResponse(validId, { tools });
      }

      if (method === "tools/call") {
        return await this.handleToolsCall(params, validId, isNotification);
      }

      if (isNotification) return undefined;
      return this.errorResponse(
        validId,
        MCP_ERROR_CODES.METHOD_NOT_FOUND,
        `Method not found: ${method}`,
      );
    } catch (error) {
      if (error instanceof McpRpcError) {
        if (isNotification) return undefined;
        return this.errorResponse(validId, error.code, error.message, error.data);
      }
      this.log(`internal error handling ${method}: ${errorMessage(error)}`);
      if (isNotification) return undefined;
      return this.errorResponse(validId, MCP_ERROR_CODES.INTERNAL_ERROR, "Internal error");
    }
  }

  private async handleToolsCall(
    params: unknown,
    id: JsonRpcId,
    isNotification: boolean,
  ): Promise<JsonRpcResponse | undefined> {
    if (!isPlainObject(params)) {
      return isNotification
        ? undefined
        : this.errorResponse(
            id,
            MCP_ERROR_CODES.INVALID_PARAMS,
            'Invalid params: expected an object with "name" and optional "arguments"',
          );
    }
    const name = params.name;
    if (typeof name !== "string" || !name.trim()) {
      return isNotification
        ? undefined
        : this.errorResponse(
            id,
            MCP_ERROR_CODES.INVALID_PARAMS,
            'Invalid params: "name" must be a non-empty string',
          );
    }
    const registered = this.tools.get(name);
    if (!registered) {
      return isNotification
        ? undefined
        : this.errorResponse(id, MCP_ERROR_CODES.INVALID_PARAMS, `Unknown tool: ${name}`);
    }
    let args: JsonObject;
    const rawArgs = params.arguments;
    if (rawArgs === undefined || rawArgs === null) {
      args = {};
    } else if (isPlainObject(rawArgs)) {
      args = rawArgs;
    } else {
      return isNotification
        ? undefined
        : this.errorResponse(
            id,
            MCP_ERROR_CODES.INVALID_PARAMS,
            'Invalid params: "arguments" must be an object',
          );
    }
    const validationError = validateJsonSchema(
      registered.definition.inputSchema,
      args,
      "arguments",
    );
    if (validationError) {
      return isNotification
        ? undefined
        : this.errorResponse(
            id,
            MCP_ERROR_CODES.INVALID_PARAMS,
            `Invalid params for tool ${name}: ${validationError}`,
          );
    }
    try {
      const result = await registered.handler(args);
      if (isNotification) return undefined;
      if (!isPlainObject(result) || !Array.isArray(result.content)) {
        return this.errorResponse(
          id,
          MCP_ERROR_CODES.INTERNAL_ERROR,
          "Internal error: tool returned an invalid result",
        );
      }
      return this.successResponse(id, result);
    } catch (error) {
      if (error instanceof McpRpcError) {
        if (isNotification) return undefined;
        return this.errorResponse(id, error.code, error.message, error.data);
      }
      this.log(`tool ${name} threw: ${errorMessage(error)}`);
      if (isNotification) return undefined;
      return this.errorResponse(id, MCP_ERROR_CODES.INTERNAL_ERROR, "Internal error");
    }
  }
}
