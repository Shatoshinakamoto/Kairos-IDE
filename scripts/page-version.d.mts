// The types of scripts/page-version.mjs, for the Vite settings that are checked with tsc.
export function sourceState(repo?: string): { commit: string; changed: boolean } | null;
export function pageVersion(options?: { repo?: string; env?: Record<string, string | undefined> }): string;
