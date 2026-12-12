// Chrome 内置 Prompt API 的最小类型声明（@types/chrome 尚未包含）。
// 只声明本项目用到的部分；字段名以 https://developer.chrome.com/docs/ai/prompt-api 为准。

type LanguageModelAvailability = 'unavailable' | 'downloadable' | 'downloading' | 'available';

interface LanguageModelExpected {
  type: 'text' | 'image' | 'audio';
  languages?: string[];
}

interface LanguageModelCreateOptions {
  signal?: AbortSignal;
  monitor?: (m: EventTarget) => void;
  expectedInputs?: LanguageModelExpected[];
  expectedOutputs?: LanguageModelExpected[];
  initialPrompts?: { role: 'system' | 'user' | 'assistant'; content: string }[];
  temperature?: number;
  topK?: number;
}

interface LanguageModelPromptOptions {
  signal?: AbortSignal;
  responseConstraint?: unknown;
  omitResponseConstraintInput?: boolean;
}

interface LanguageModelSession {
  prompt(input: string, options?: LanguageModelPromptOptions): Promise<string>;
  clone(options?: { signal?: AbortSignal }): Promise<LanguageModelSession>;
  destroy(): void;
  /** 新方法名；旧版本叫 measureInputUsage。传 responseConstraint 时 schema 也计入用量 */
  measureContextUsage?(input: string, options?: LanguageModelPromptOptions): Promise<number>;
  measureInputUsage?(input: string, options?: LanguageModelPromptOptions): Promise<number>;
  /** 新字段名；旧版本叫 inputQuota / inputUsage */
  readonly contextWindow?: number;
  readonly contextUsage?: number;
  readonly inputQuota?: number;
  readonly inputUsage?: number;
}

interface LanguageModelStatic {
  availability(options?: LanguageModelCreateOptions): Promise<LanguageModelAvailability>;
  create(options?: LanguageModelCreateOptions): Promise<LanguageModelSession>;
}

// 不支持的浏览器里这个全局不存在，使用前用 typeof 判断
declare const LanguageModel: LanguageModelStatic;
