// 领域类型：插件端与 Worker 端共用的数据形状

/** 收藏夹文件夹树（只含文件夹，不含书签本体，控制 token 用量） */
export interface FolderNode {
  id: string;
  title: string;
  children?: FolderNode[];
}

/** 单条书签的最小元数据。隐私红线：只传标题 + URL，不传页面内容 */
export interface BookmarkMeta {
  id: string;
  title: string;
  url: string;
  parentId?: string;
}

/** 单条收藏的分类建议 */
export interface Suggestion {
  /** 建议归入的现有文件夹 id；为空表示建议新建 */
  folderId?: string;
  /** 建议新建的文件夹名（folderId 为空时有效） */
  newFolderName?: string;
  /** 展示给用户的一句话理由 */
  reason?: string;
  /** 0–1 的置信度。只有能给出概率的引擎（如决策模型）才填 */
  confidence?: number;
}

/** 整理方案：一组「把书签 X 移到文件夹 Y」的操作，插件端渲染 diff 并执行 */
export interface OrganizePlan {
  createFolders: { tempId: string; title: string; parentId: string }[];
  moves: { bookmarkId: string; toFolderId: string }[]; // toFolderId 可引用 tempId
}

export interface ClassifyInput {
  title: string;
  url: string;
  folderTree: FolderNode[];
}

export interface OrganizeInput {
  bookmarks: BookmarkMeta[];
  folderTree: FolderNode[];
  /**
   * 条目是视频：标题常常看不出主题（玩笑、引语、标题党），链接里也只有编号。
   * 设为 true 时成批整理的 prompt 多一条「没把握就不动，不要塞进最接近的宽泛分类」。
   * 书签不设：网页标题加域名通常足够判断。逐条整理（本地模型）不看这个标记——
   * 2026-12-12 试过给它加同样的规则，结果没有变化
   */
  vagueTitles?: boolean;
}

/**
 * 引擎接口定在任务层而不是 chat 层：
 * 生成式模型用 runClassify / runOrganize + 一个 ChatFn 实现；
 * 不生成文字的决策模型可以直接实现这两个方法。
 */
export interface ModelProvider {
  classify(input: ClassifyInput): Promise<Suggestion>;
  organize(input: OrganizeInput, options?: OrganizeOptions): Promise<OrganizePlan>;
}

export interface OrganizeOptions {
  /** 每批送给模型的书签数。上下文小的模型（本地模型）要调小 */
  batchSize?: number;
  /** 每完成一批回调一次，done / total 以批为单位 */
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
}

export interface ChatOptions {
  maxTokens: number;
  /** 期望输出的 JSON Schema。支持结构化输出的引擎用它约束模型，不支持的忽略 */
  schema: object;
  signal?: AbortSignal;
}

/** 把一段 prompt 发给模型、拿回文本。三档引擎的差别只在这个函数 */
export type ChatFn = (prompt: string, options: ChatOptions) => Promise<string>;
