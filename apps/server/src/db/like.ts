export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

export function likePattern(value: string): string {
  return `%${escapeLike(value)}%`;
}
