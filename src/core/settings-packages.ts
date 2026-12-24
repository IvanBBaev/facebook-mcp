// The package settings of `settings.ts`: reading FB_TOOL_PACKAGES and warning
// about old profile names. Which names exist is decided in `mcp/packages.ts`.

import { PROFILE_ALIASES } from './types.js';

/** Reports one startup warning. */
type Warn = (code: string, message: string, field?: string) => void;

/** `undefined` ⇒ default expansion (F11). A present-but-empty value warns and falls back. */
export function resolveToolPackages(
  raw: string | undefined,
  csv: (key: string) => string[],
  warn: Warn,
): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  const names = csv('FB_TOOL_PACKAGES');
  if (names.length === 0) {
    warn(
      'empty-tool-packages',
      'FB_TOOL_PACKAGES is set but lists no package names; falling back to the default package expansion.',
      'FB_TOOL_PACKAGES',
    );
    return undefined;
  }
  return names;
}

/** Warn about a profile named by its old name (I30); it keeps its meaning in 1.x. */
export function reportOldProfileNames(
  key: string,
  names: readonly string[],
  warn: Warn,
): void {
  for (const [old, current] of Object.entries(PROFILE_ALIASES)) {
    if (!names.includes(old)) continue;
    warn(
      'deprecated-setting',
      `${key} names the "${old}" profile, which is now called "${current}"; write ` +
        `"${current}" instead. "${old}" there means the six default packages, not the ` +
        `"${old}" package, which is always loaded. The old name is still read in 1.x ` +
        'and stops working in 2.0.',
      key,
    );
  }
}
