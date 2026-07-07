// 领域类型：插件端与 Worker 端共享的数据形状（插件侧暂时复制一份，M1 考虑抽 shared 包）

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
}

/** 整理方案：一组「把书签 X 移到文件夹 Y」的操作，插件端渲染 diff 并执行 */
export interface OrganizePlan {
  createFolders: { tempId: string; title: string; parentId: string }[];
  moves: { bookmarkId: string; toFolderId: string }[]; // toFolderId 可引用 tempId
}
