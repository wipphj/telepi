export interface ModelRef {
  provider: string;
  id: string;
}

/**
 * 按 provider/id 子串匹配模型。
 * 模型 id 本身可能含斜杠（如 magpie/workbuddy/qwen4-max），需先尝试完整的 provider/id 精确匹配。
 */
export function matchModels<T extends ModelRef>(models: readonly T[], query: string): T[] {
  const raw = query.trim();
  const parts = raw
    .toLowerCase()
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
  const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const full = (m: ModelRef) => `${m.provider}/${m.id}`.toLowerCase();

  if (parts.length === 0) return [];
  const lower = raw.toLowerCase();

  // 完整 "provider/id" 精确匹配（兼容 id 含斜杠）
  let hits = models.filter((m) => full(m) === lower);
  if (hits.length > 0) return hits;

  // "provider/id..."：首段匹配 provider，其余段匹配 id（精确优先，再子串）
  if (parts.length >= 2) {
    const head = parts[0] ?? '';
    const tail = parts.slice(1).join('/');
    hits = models.filter(
      (m) => m.provider.toLowerCase().includes(head) && eq(m.id, tail),
    );
    if (hits.length === 0) {
      hits = models.filter(
        (m) => m.provider.toLowerCase().includes(head) && m.id.toLowerCase().includes(tail),
      );
    }
    if (hits.length > 0) return hits;
  }

  // 单段（或无 provider 命中）：精确匹配模型 id，再退到 provider/id 子串
  hits = models.filter((m) => eq(m.id, lower));
  if (hits.length === 0) {
    hits = models.filter(
      (m) => m.provider.toLowerCase().includes(lower) || m.id.toLowerCase().includes(lower),
    );
  }
  return hits;
}
