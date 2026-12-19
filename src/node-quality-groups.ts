/**
 * [INPUT]: Parsed Surge policy groups and a proposed Bridge candidate list.
 * [OUTPUT]: Candidate list with the minimum members restored for affected groups.
 * [POS]: Pure guard for the profile builder and the quality preview.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
export type QualityGroup = { explicit: string[]; includes: string[]; includeAll: boolean; regex?: string };

const matchesFilter = (name: string, expression: string | undefined) => {
  if (!expression) return true;
  const inline = /^\(\?([ims]+)\)/.exec(expression);
  const regex = new RegExp(inline ? expression.slice(inline[0].length) : expression, inline?.[1]);
  return regex.test(name);
};

export const guardQualityGroups = ({
  groups, bridge, names, allProxies, exclusions,
}: {
  groups: Map<string, QualityGroup>;
  bridge: string;
  names: string[];
  allProxies: string[];
  exclusions: Set<string>;
}) => {
  const candidates = new Set(names.filter(name => !exclusions.has(name)));
  const protectedGroups = new Map<string, string>();
  if (candidates.size === names.length) return { candidates: names, protectedGroups };
  const resolveMembers = (bridgeMembers: Set<string>) => {
    const memo = new Map<string, Set<string>>();
    const resolve = (name: string, visiting = new Set<string>()): Set<string> => {
      if (name === bridge) return bridgeMembers;
      const cached = memo.get(name);
      if (cached) return cached;
      const group = groups.get(name);
      if (!group || visiting.has(name)) return new Set();
      const next = new Set(visiting).add(name);
      const members = new Set(group.explicit.filter(member =>
        !groups.has(member) && member !== bridge || resolve(member, next).size));
      const included = group.includes.flatMap(member => [...resolve(member, next)]);
      if (group.includeAll) included.push(...allProxies);
      for (const member of included) {
        if (matchesFilter(member, group.regex)) members.add(member);
      }
      memo.set(name, members);
      return members;
    };
    return (name: string) => resolve(name);
  };

  try {
    const full = resolveMembers(new Set(names));
    if (!candidates.size && names[0]) {
      candidates.add(names[0]);
      protectedGroups.set(bridge, names[0]);
    }
    for (const group of groups.keys()) {
      if (group === bridge || !full(group).size || resolveMembers(candidates)(group).size) continue;
      const backup = names.find(name => !candidates.has(name) && resolveMembers(new Set([...candidates, name]))(group).size);
      if (!backup) return { candidates: names, protectedGroups, unsupported: true };
      candidates.add(backup);
      protectedGroups.set(group, backup);
    }
  } catch {
    // Surge accepts ICU expressions which JavaScript cannot always evaluate safely.
    return { candidates: names, protectedGroups, unsupported: true };
  }
  return { candidates: names.filter(name => candidates.has(name)), protectedGroups };
};
