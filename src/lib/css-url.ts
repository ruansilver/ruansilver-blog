const CSS_STRING_SPECIAL = /[\0-\x1f"\\\x7f]/g;

/** Serialize an untrusted URL as a quoted CSS url() value. */
export function cssUrl(value: string): string {
  const escaped = value.replace(CSS_STRING_SPECIAL, (character) => {
    if (character === '\0') return '\ufffd';
    if (character === '"') return '\\"';
    if (character === '\\') return '\\\\';
    return `\\${character.codePointAt(0)?.toString(16)} `;
  });
  return `url("${escaped}")`;
}
