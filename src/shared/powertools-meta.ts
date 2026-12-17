import { closeSync, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { resolvePowertoolsProvidersPath } from "./paths.js";
import { redactSecrets } from "./redact.js";
import type { PowertoolsMetaResult, PowertoolsProviderMeta } from "./types.js";

const MAX_PROVIDERS_FILE_BYTES = 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeString(value: unknown): string {
  if (typeof value === "string") return redactSecrets(value.trim());
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function firstString(record: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const value = safeString(record[key]);
    if (value) return value;
  }
  return "";
}

function extractModelId(entry: unknown): string {
  if (typeof entry === "string") return safeString(entry);
  if (isRecord(entry)) {
    return firstString(entry, ["id", "name", "model", "slug"]);
  }
  return "";
}

function normalizeProvider(raw: unknown, fallbackId = ""): PowertoolsProviderMeta | null {
  if (!isRecord(raw)) return null;
  const id = firstString(raw, ["id", "providerId", "slug"]) || fallbackId;
  const name = firstString(raw, ["name", "displayName", "label"]) || id;
  const protocol = firstString(raw, ["protocol", "type", "apiType", "kind", "adapter"]);
  const baseUrl = firstString(raw, ["baseUrl", "baseURL", "base_url", "url", "endpoint"]);

  const models: string[] = [];
  const rawModels = raw.models ?? raw.modelList ?? raw.model;
  if (Array.isArray(rawModels)) {
    for (const entry of rawModels) {
      const model = extractModelId(entry);
      if (model) models.push(model);
    }
  } else if (typeof rawModels === "string") {
    for (const part of rawModels.split(",")) {
      const model = safeString(part);
      if (model) models.push(model);
    }
  } else if (rawModels !== undefined) {
    const model = extractModelId(rawModels);
    if (model) models.push(model);
  }

  if (!id && !name && !protocol && !baseUrl && models.length === 0) return null;
  return {
    id,
    name,
    protocol,
    baseUrl,
    models: Array.from(new Set(models)),
  };
}

function extractProviders(parsed: unknown): PowertoolsProviderMeta[] | null {
  const providers: PowertoolsProviderMeta[] = [];
  if (Array.isArray(parsed)) {
    for (const entry of parsed) {
      const provider = normalizeProvider(entry);
      if (provider) providers.push(provider);
    }
    return providers;
  } else if (isRecord(parsed)) {
    const candidate = parsed.providers ?? parsed.aiProviders ?? parsed.ai_providers;
    if (Array.isArray(candidate)) {
      for (const entry of candidate) {
        const provider = normalizeProvider(entry);
        if (provider) providers.push(provider);
      }
    } else if (isRecord(candidate)) {
      for (const [key, value] of Object.entries(candidate)) {
        const provider = normalizeProvider(value, safeString(key));
        if (provider) providers.push(provider);
      }
    }
    return providers;
  }
  return null;
}

export function readPowertoolsProvidersMeta(home?: string): PowertoolsMetaResult {
  const path = resolvePowertoolsProvidersPath(home);
  const unavailable: PowertoolsMetaResult = { available: false, path, providers: [] };
  try {
    const linkStats = lstatSync(path);
    if (linkStats.isSymbolicLink() || !linkStats.isFile()) return unavailable;
    if (linkStats.size > MAX_PROVIDERS_FILE_BYTES) return unavailable;

    const fd = openSync(path, "r");
    try {
      const fileStats = fstatSync(fd);
      if (!fileStats.isFile() || fileStats.size > MAX_PROVIDERS_FILE_BYTES) return unavailable;
      const raw = readFileSync(fd, "utf8");
      const parsed: unknown = JSON.parse(raw);
      const providers = extractProviders(parsed);
      if (providers === null) return unavailable;
      return { available: true, path, providers };
    } finally {
      closeSync(fd);
    }
  } catch {
    return unavailable;
  }
}
