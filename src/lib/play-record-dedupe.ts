import type { PlayRecord } from './types';

/**
 * 观看记录防呆与跨源去重工具。
 *
 * 目标：同一部内容（标题 + 年份）只保留一条观看记录。
 * 当用户切换播放源后，新的记录会覆盖旧源记录，而不是新增一条。
 *
 * content_key 约定：
 *   - 优先使用客户端显式传入的 record.content_key（需与客户端算法一致）；
 *   - 否则由标题 + 年份归一化生成：`normalizedTitle|year`。
 */
const PUNCTUATION_PATTERN =
  /[\s·:：\-_—,.，。!！?？'"“”‘’()（）[\]【】]/g;

export function normalizePlayRecordTitle(value: unknown): string {
  const raw = typeof value === 'string' ? value : String(value ?? '');
  try {
    return raw
      .normalize('NFKC')
      .toLowerCase()
      .replace(PUNCTUATION_PATTERN, '');
  } catch {
    return raw.toLowerCase().replace(PUNCTUATION_PATTERN, '');
  }
}

export function normalizePlayRecordYear(value: unknown): string {
  const raw = typeof value === 'string' ? value : String(value ?? '');
  const matched = raw.match(/\d{4}/);
  return matched ? matched[0] : 'unknown';
}

export function buildPlayRecordContentKey(
  record: Partial<PlayRecord> | null | undefined,
): string {
  if (!record) return 'unknown|unknown';
  const explicit =
    typeof record.content_key === 'string' ? record.content_key.trim() : '';
  if (explicit) return explicit;

  const titleSource =
    record.title || record.search_title || '';
  const normalizedTitle = normalizePlayRecordTitle(titleSource);
  if (!normalizedTitle) return `unknown|${normalizePlayRecordYear(record.year)}`;

  return `${normalizedTitle}|${normalizePlayRecordYear(record.year)}`;
}

export interface DedupePlayRecordsResult {
  records: Record<string, PlayRecord>;
  /** 被新记录取代而删除的旧 key（source+id） */
  replacedKeys: string[];
}

/**
 * 按内容维度合并观看记录：同一 content_key 只保留 save_time 最新的一条。
 * 用于：
 *   1. 保存前清理同一内容在其它播放源下的旧记录；
 *   2. 读取时兜底清理历史遗留的重复记录。
 */
export function dedupePlayRecords(
  records: Record<string, PlayRecord>,
): DedupePlayRecordsResult {
  const entries = Object.entries(records || {});
  const latestByContent = new Map<
    string,
    { key: string; saveTime: number }
  >();

  for (const [key, record] of entries) {
    if (!record) continue;
    const contentKey = buildPlayRecordContentKey(record);
    const saveTime = Number(record.save_time) || 0;
    const current = latestByContent.get(contentKey);
    if (
      !current ||
      saveTime > current.saveTime ||
      (saveTime === current.saveTime && key > current.key)
    ) {
      latestByContent.set(contentKey, { key, saveTime });
    }
  }

  const keepKeys = new Set<string>();
  latestByContent.forEach((entry) => keepKeys.add(entry.key));

  const deduped: Record<string, PlayRecord> = {};
  const replacedKeys: string[] = [];
  for (const [key, record] of entries) {
    if (keepKeys.has(key)) {
      deduped[key] = record;
    } else {
      replacedKeys.push(key);
    }
  }

  return { records: deduped, replacedKeys };
}
