/**
 * [INPUT]: Source options and URI links with fragment or VMess JSON display names.
 * [OUTPUT]: Validated protocol selections, protocol counts and literal name filtering.
 * [POS]: Runtime-neutral source selection used before previews and syncs.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import type { CliConfig, SubscriptionOptions, SubscriptionProtocol } from '../types/cli-config';
import { nativeProtocol, subscriptionNodeName } from '../native/proxy';

export const subscriptionProtocols: SubscriptionProtocol[] = ['vless', 'anytls', 'ss', 'vmess', 'trojan', 'hysteria2', 'tuic'];
export const subscriptionProtocol = (link: string) => {
  const type = nativeProtocol(link);
  return type === 'tuic-v5' ? 'tuic' : type || 'unknown';
};

export const normalizeSubscriptionProtocols = (input: unknown): SubscriptionProtocol[] | undefined => {
  if (input === undefined) return;
  if (!Array.isArray(input) || input.some(value => !subscriptionProtocols.includes(value))) {
    throw new Error('订阅协议选择无效，请重新选择。');
  }
  return subscriptionProtocols.filter(value => input.includes(value));
};

export const acceptsSubscriptionProtocol = (type: string, protocols?: SubscriptionProtocol[]) =>
  protocols === undefined || protocols.includes(type as SubscriptionProtocol);

export const subscriptionProtocolCounts = (nodes: string[]) => {
  const counts: Record<string, number> = Object.create(null);
  for (const node of nodes) {
    const type = subscriptionProtocol(node);
    counts[type] = (counts[type] ?? 0) + 1;
  }
  return counts;
};

// A narrower snapshot must never satisfy a later expanded selection while offline.
export const subscriptionCacheCoversProtocols = (cached: SubscriptionProtocol[] | undefined, options: SubscriptionOptions, mode: CliConfig['runtimeMode']) =>
  cached === undefined || (options.protocols ?? subscriptionProtocols)
    .filter(type => mode === 'surge-native' || type === 'vless').every(type => cached.includes(type));

export const normalizeSubscriptionOptions = (input?: Partial<SubscriptionOptions>): SubscriptionOptions => ({
  enabled: input?.enabled !== false,
  include: typeof input?.include === 'string' ? input.include.trim() : '',
  exclude: typeof input?.exclude === 'string' ? input.exclude.trim() : '',
  skipUnsupported: input?.skipUnsupported === true,
  ...(input?.protocols === undefined ? {} : { protocols: normalizeSubscriptionProtocols(input.protocols) }),
});

export const subscriptionOptionsForUrl = (config: CliConfig, url: string) => {
  const index = config.subscriptionUrls?.findIndex(value => value.trim() === url.trim()) ?? -1;
  return normalizeSubscriptionOptions(index < 0 ? undefined : config.subscriptionOptions?.[index]);
};

export const filterSubscriptionNodes = (nodes: string[], options: SubscriptionOptions) => {
  if (!options.enabled) return [];
  const include = options.include.toLowerCase();
  const exclude = options.exclude.toLowerCase();
  return nodes.filter(link => {
    if (!acceptsSubscriptionProtocol(subscriptionProtocol(link), options.protocols)) return false;
    let name = '';
    try { name = subscriptionNodeName(link).toLowerCase(); } catch { return false; }
    return (!include || name.includes(include)) && (!exclude || !name.includes(exclude));
  });
};
