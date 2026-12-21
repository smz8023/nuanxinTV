import { BRAND } from '../../shared/brand.ts';
import type { McpDeps } from './tools.ts';

function chinese(deps: McpDeps): boolean {
  return (deps.locale || Intl.DateTimeFormat().resolvedOptions().locale).toLowerCase().startsWith('zh');
}

export function accountHint(deps: McpDeps): string {
  return chinese(deps)
    ? `在 ${BRAND.displayName} 设置 → 模型供应商（/settings/providers）配置自带 API Key。`
    : `Add your own API key in ${BRAND.displayName} Settings → Model Providers (/settings/providers).`;
}

export function needsLogin(error: unknown): boolean {
  return error instanceof Error &&
    /^(?:OpenDesign .*HTTP 401\b|OpenDesign account is not signed in\b)/i.test(error.message);
}
