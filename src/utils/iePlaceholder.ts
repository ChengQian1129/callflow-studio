const squashWhitespace = (value: string): string => value.replace(/\s+/g, ' ').trim();

const truncate = (value: string, maxLen: number): string => {
  if (value.length <= maxLen) return value;
  if (maxLen <= 3) return value.slice(0, Math.max(0, maxLen));
  return `${value.slice(0, maxLen - 3)}...`;
};

export const formatExamplePlaceholder = (example: unknown, opts?: { maxLen?: number }): string | undefined => {
  if (example === undefined || example === null) return undefined;
  const maxLen = Math.max(20, Math.min(500, Math.floor(opts?.maxLen ?? 200)));

  if (typeof example === 'string') {
    const cleaned = squashWhitespace(example);
    return cleaned ? truncate(cleaned, maxLen) : undefined;
  }

  if (typeof example === 'number' || typeof example === 'boolean') {
    return truncate(String(example), maxLen);
  }

  if (typeof example === 'object') {
    try {
      const json = JSON.stringify(example);
      const cleaned = squashWhitespace(json);
      return cleaned ? truncate(cleaned, maxLen) : undefined;
    } catch {
      return undefined;
    }
  }

  return undefined;
};

