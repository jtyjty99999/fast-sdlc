import {
  MODEL_PROVIDER_LABELS,
  isMetadataHost,
  type OverviewData,
} from '@autosdd/shared';
import type { AppConfig } from '../../config';
import type { ModelRuntime } from '../../domain/models/repository';
import { badRequest } from '../../http/errors';
import type { AgentExecutor } from '../types';
import { AnthropicExecutor } from './anthropic';
import { MockExecutor } from './mock';
import { OpenAICompatibleExecutor } from './openai';

const OFFICIAL_ANTHROPIC_ORIGINS = new Set(['https://api.anthropic.com']);
const OFFICIAL_OPENAI_ORIGINS = new Set(['https://api.openai.com']);

function assertAllowedBaseUrl(baseUrl: string, modelName: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw badRequest('INVALID_BASE_URL', `模型「${modelName}」的 Base URL 格式不合法`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw badRequest('INVALID_BASE_URL', `模型「${modelName}」的 Base URL 必须是 http(s) 地址`);
  }
  if (isMetadataHost(parsed.hostname)) {
    throw badRequest('INVALID_BASE_URL', `模型「${modelName}」不允许指向本机元数据地址`);
  }
  return parsed;
}

export function createExecutorForModel(
  model: ModelRuntime,
  config: AppConfig,
): AgentExecutor {
  if (model.provider === 'mock') {
    return new MockExecutor({
      delayMs: config.mockDelayMs,
      failStep: config.mockFailStep,
    });
  }

  if (model.provider === 'anthropic') {
    const parsedBase = model.baseUrl ? assertAllowedBaseUrl(model.baseUrl, model.name) : undefined;
    const allowEnvFallback = !parsedBase || OFFICIAL_ANTHROPIC_ORIGINS.has(parsedBase.origin);
    const apiKey = model.apiKey ?? (allowEnvFallback ? config.anthropicApiKey : undefined);
    if (!apiKey) {
      throw badRequest(
        'LLM_NOT_CONFIGURED',
        allowEnvFallback
          ? `模型「${model.name}」未配置 API Key，请在模型管理中保存，或设置 ANTHROPIC_API_KEY`
          : `模型「${model.name}」使用自定义 Base URL，请在模型管理中显式保存 API Key`,
      );
    }
    return new AnthropicExecutor({
      apiKey,
      model: model.modelId,
      baseURL: model.baseUrl || undefined,
      maxTokens: model.maxTokens,
    });
  }

  if (!model.baseUrl) {
    throw badRequest('INVALID_BASE_URL', `模型「${model.name}」缺少 Base URL`);
  }
  const parsedOpenAi = assertAllowedBaseUrl(model.baseUrl, model.name);
  const allowOpenAiEnv = OFFICIAL_OPENAI_ORIGINS.has(parsedOpenAi.origin);
  return new OpenAICompatibleExecutor({
    baseUrl: model.baseUrl,
    model: model.modelId,
    apiKey: model.apiKey ?? (allowOpenAiEnv ? config.openaiApiKey : undefined),
    maxTokens: model.maxTokens,
  });
}

export function executorInfoForModel(
  model: ModelRuntime | undefined,
): OverviewData['executor'] {
  if (!model) {
    return { kind: 'mock', model: 'mock', label: '未配置默认模型' };
  }
  return {
    kind: model.provider,
    model: model.modelId,
    label: `${MODEL_PROVIDER_LABELS[model.provider]} · ${model.name}`,
  };
}
