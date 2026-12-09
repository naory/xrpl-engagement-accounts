// Pure document shell for the public fragments. server.ts calls this; the Why
// tests call it too, so they do not have to boot the ledger server.

export const THEME_BOOT = /^<script data-theme-boot>[\s\S]*?<\/script>\r?\n?/

export function splitThemeBoot(fragment: string): { boot: string; body: string } {
  const match = THEME_BOOT.exec(fragment)
  if (!match) return { boot: '', body: fragment }
  return { boot: match[0].trimEnd(), body: fragment.slice(match[0].length) }
}

export function pageHtml(fragment: string, inject: string): string {
  const { boot, body } = splitThemeBoot(fragment)
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">${boot}<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>Engagement Accounts</title>${inject}</head><body>${body}</body></html>`
}
