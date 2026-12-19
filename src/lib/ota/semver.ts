export interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

// 支持平台前缀：手机端版本以 V 开头（如 V1.3.2），TV 端版本以 T 开头（如 T1.3.1），
// 同时兼容历史的小写 v 前缀（v1.3.0）。
const SEMVER_REGEX =
  /^[vVtT]?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseSemver(raw: string | null | undefined): ParsedVersion | null {
  if (!raw) return null;

  const match = SEMVER_REGEX.exec(raw.trim());
  if (!match) return null;

  return {
    major: Number(match[1] || 0),
    minor: Number(match[2] || 0),
    patch: Number(match[3] || 0),
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

function comparePrerelease(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;

  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const left = a[index];
    const right = b[index];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    if (left === right) continue;

    const leftNumeric = /^\d+$/.test(left);
    const rightNumeric = /^\d+$/.test(right);

    if (leftNumeric && rightNumeric) {
      return Number(left) > Number(right) ? 1 : -1;
    }
    if (leftNumeric) return -1;
    if (rightNumeric) return 1;

    return left > right ? 1 : -1;
  }

  return 0;
}

/**
 * 比较两个语义化版本。
 * 返回值 > 0 表示 left 更新，< 0 表示 left 更旧，0 表示相同或无法比较。
 */
export function compareSemver(
  left: string | null | undefined,
  right: string | null | undefined,
): number {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) return 0;

  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;

  return comparePrerelease(a.prerelease, b.prerelease);
}

/**
 * latest 是否比 current 更新。
 * 当 current 缺失或无法解析时返回 false，避免把未知版本号误判为需要升级。
 */
export function isNewerVersion(
  latest: string | null | undefined,
  current: string | null | undefined,
): boolean {
  if (!parseSemver(latest) || !parseSemver(current)) return false;
  return compareSemver(latest, current) > 0;
}
