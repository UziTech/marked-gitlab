export interface ReferenceMatch {
  raw: string;
  type: string;
  href: string;
  text: string;
  className: string;
  title?: string;
  isUrl: boolean;
}

export interface ParseReferenceOptions {
  externalIssueTracker?: boolean;
}

const PROJ_PATH = '(?:[a-zA-Z0-9_\\-.]+\\/)+[a-zA-Z0-9_\\-.]+';
const BRACKET_KINDS = 'issue|epic|work_item|cadence|vulnerability|feature_flag|contact|wiki_page';
const ESCAPE_REF_REGEX = new RegExp(
  `^\\\\([@#!~$%&^]|\\[(?:${BRACKET_KINDS}):|[A-Z]{2,}[A-Z0-9_]*-\\d+|\\/?${PROJ_PATH}[>~%#!$&^])`,
  'i',
);
const PROJECT_SHORTHAND_REGEX = new RegExp(`^(${PROJ_PATH})>`);
const GITLAB_URL_REGEX = /^https?:\/\/[^/]+(?:\/groups)?\/((?:(?!-\/)[a-zA-Z0-9_\-.]+\/)*(?!-\/)[a-zA-Z0-9_\-.]+)\/(?:-\/)?(issues|work_items|merge_requests|epics|snippets|wikis|commit|compare|milestones|alert_management|security\/vulnerabilities)(?:\/([^\s#?]+))?(?:#note_(\d+))?/;
const ALERT_REF_REGEX = new RegExp(`^(${PROJ_PATH})?\\^alert#(\\d+)`);
const COMMIT_RANGE_REGEX = /^((?:(?:[a-zA-Z0-9_\-.]+\/)*[a-zA-Z0-9_\-.]+@)?)([0-9a-f]{7,40})\.\.\.([0-9a-f]{7,40})/i;
const COMMIT_SHA_REGEX = /^((?:(?:[a-zA-Z0-9_\-.]+\/)*[a-zA-Z0-9_\-.]+@)?)([0-9a-f]{7,40})(?![0-9a-fA-F])/i;
const EPIC_REGEX = /^([a-zA-Z0-9_\-.]{2,}(?:\/[a-zA-Z0-9_\-.]+)*)?&(\d+)(\+s|\+)?/;
const ITEM_REGEX = new RegExp(`^(${PROJ_PATH})?([#!$])(\\d+)(\\+s|\\+)?`);
const LABEL_REGEX = new RegExp(`^(\\/?${PROJ_PATH})?~("([^"]+)"|[a-zA-Z0-9_\\-.:]*[a-zA-Z0-9_\\-:])`);
const MILESTONE_REGEX = new RegExp(`^(\\/?${PROJ_PATH})?%("([^"]+)"|[a-zA-Z0-9_\\-]+(?:\\.[a-zA-Z0-9_\\-]+)*)`);

export function parseGitlabReference(
  src: string,
  baseUrl = 'https://gitlab.com',
  defaultProject = '',
  options: ParseReferenceOptions = {},
): ReferenceMatch | null {
  // Escaped references: e.g. \#123, \@user, \!123, \~label, \%milestone, \&123, \$123, \^alert#123, \GL-123, \group/project>
  if (ESCAPE_REF_REGEX.test(src)) {
    return null;
  }

  const cleanBaseUrl = baseUrl.replace(/\/+$/, '');
  const baseOrigin = cleanBaseUrl.replace(/^(https?:\/\/[^/]+).*$/i, '$1');
  const cleanProject = defaultProject.replace(/^\/+|\/+$/g, '');
  const projectBase = cleanProject ? `${cleanBaseUrl}/${cleanProject}` : cleanBaseUrl;

  // Bracket references: [issue:...], [work_item:...], [epic:...], [cadence:...], [vulnerability:...], [feature_flag:...], [contact:...], [wiki_page:...]
  const bracketMatch = src.match(
    /^\[(issue|work_item|epic|cadence|vulnerability|feature_flag|contact|wiki_page):([^\]]+)\]/,
  );
  if (bracketMatch) {
    const [, kind, target] = bracketMatch;
    let href = '';
    const className = `gfm gfm-${kind}`;
    if (kind === 'contact') {
      href = `mailto:${target}`;
    } else if (kind === 'wiki_page') {
      const [rawTarget, ...hashParts] = target.split('#');
      const hash = hashParts.length > 0 ? `#${hashParts.join('#')}` : '';
      const colonIdx = rawTarget.lastIndexOf(':');
      if (colonIdx !== -1) {
        const proj = rawTarget.slice(0, colonIdx);
        const pageSlug = rawTarget.slice(colonIdx + 1).trim().replace(/\s+/g, '-');
        href = `${cleanBaseUrl}/${proj}/-/wikis/${encodeURIComponent(pageSlug)}${hash}`;
      } else {
        const pageSlug = rawTarget.trim().replace(/\s+/g, '-');
        href = `${projectBase}/-/wikis/${encodeURIComponent(pageSlug)}${hash}`;
      }
    } else if (kind === 'cadence') {
      const cleanTarget = target.replace(/^"(.*)"$/, '$1');
      const isId = /^\d+$/.test(cleanTarget);
      href = isId
        ? `${projectBase}/-/cadences/${cleanTarget}`
        : `${projectBase}/-/cadences?title=${encodeURIComponent(cleanTarget)}`;
    } else {
      const parts = target.split('/');
      const id = parts.pop()!;
      const proj = parts.length > 0 ? `${cleanBaseUrl}/${parts.join('/')}` : projectBase;
      const resourceMap: Record<string, string> = {
        issue: 'issues',
        work_item: 'work_items',
        epic: 'epics',
        vulnerability: 'security/vulnerabilities',
        feature_flag: 'feature_flags',
      };
      href = `${proj}/-/${resourceMap[kind]}/${id}`;
    }
    return {
      raw: bracketMatch[0],
      type: kind,
      href,
      text: bracketMatch[0],
      className,
      isUrl: false,
    };
  }

  // Project reference shorthand: namespace/project>
  const projectMatch = src.match(PROJECT_SHORTHAND_REGEX);
  if (projectMatch) {
    const target = projectMatch[1];
    return {
      raw: projectMatch[0],
      type: 'project',
      href: `${cleanBaseUrl}/${target}`,
      text: target,
      className: 'gfm gfm-project',
      isUrl: false,
    };
  }

  // External issue tracker key: GL-123 or PROJ-456 (opt-in)
  if (options.externalIssueTracker) {
    const issueKeyMatch = src.match(/^([A-Z]{2,}[A-Z0-9_]*-\d+)(\+s|\+)?/);
    if (issueKeyMatch) {
      const key = issueKeyMatch[1];
      const suffix = issueKeyMatch[2];
      return {
        raw: issueKeyMatch[0],
        type: 'issue',
        href: `${projectBase}/-/issues/${key}`,
        text: issueKeyMatch[0],
        className: 'gfm gfm-issue',
        title: suffix ? `Show issue ${suffix === '+s' ? 'summary' : 'title'}` : undefined,
        isUrl: false,
      };
    }
  }

  // GitLab URL references (comments, designs, wikis, issues, work items, merge requests, epics, snippets, commits, compares, milestones, alerts, vulnerabilities)
  if (src.toLowerCase().startsWith(`${baseOrigin.toLowerCase()}/`)) {
    const gitlabUrlMatch = src.match(GITLAB_URL_REGEX);
    if (gitlabUrlMatch) {
      let rawUrl = gitlabUrlMatch[0];
      const punctMatch = rawUrl.match(/[.,;)]+$/);
      if (punctMatch) {
        rawUrl = rawUrl.slice(0, -punctMatch[0].length);
      }
      const [, projPath, resource, sub, noteId] = gitlabUrlMatch;
      const cleanSub = punctMatch && sub ? sub.replace(/[.,;)]+$/, '') : sub;
      const isSameProject = Boolean(
        cleanProject
          && (projPath === cleanProject
            || cleanProject.startsWith(`${projPath}/`)
            || projPath.startsWith(`${cleanProject}/`)),
      );
      const prefix = isSameProject ? '' : projPath;
      const commitPrefix = prefix ? `${prefix}@` : '';

      let text = '';
      let type = '';
      let className = '';
      let title: string | undefined;

      if (resource === 'wikis' && cleanSub) {
        type = 'wiki_page';
        className = 'gfm gfm-wiki_page';
        text = decodeURIComponent(cleanSub).replace(/-/g, ' ');
      } else if (resource === 'commit' && cleanSub) {
        type = 'commit';
        className = 'gfm gfm-commit';
        const sha = cleanSub.slice(0, 8);
        text = noteId ? `${commitPrefix}${sha} (comment ${noteId})` : `${commitPrefix}${sha}`;
      } else if (resource === 'compare' && cleanSub) {
        type = 'commit_range';
        className = 'gfm gfm-commit_range';
        text = `${commitPrefix}${cleanSub}`;
      } else if (resource === 'milestones' && cleanSub) {
        type = 'milestone';
        className = 'gfm gfm-milestone';
        text = `${prefix}%${cleanSub}`;
      } else if (resource === 'alert_management' && cleanSub) {
        type = 'alert';
        className = 'gfm gfm-alert';
        text = `${prefix}^alert#${cleanSub}`;
      } else if (resource === 'security/vulnerabilities' && cleanSub) {
        type = 'vulnerability';
        className = 'gfm gfm-vulnerability';
        text = `[vulnerability:${cleanSub}]`;
      } else if (cleanSub) {
        const resourceInfo: Record<string, { kind: string; sigil: string }> = {
          issues: { kind: 'issue', sigil: '#' },
          work_items: { kind: 'work_item', sigil: '#' },
          merge_requests: { kind: 'merge_request', sigil: '!' },
          epics: { kind: 'epic', sigil: '&' },
          snippets: { kind: 'snippet', sigil: '$' },
        };
        const info = resourceInfo[resource];
        if (noteId) {
          const id = cleanSub.split('/')[0];
          type = info.kind;
          className = `gfm gfm-${info.kind}`;
          text = `${prefix}${info.sigil}${id} (comment ${noteId})`;
        } else if (resource === 'issues' && cleanSub.includes('designs')) {
          const subParts = cleanSub.split('/');
          const id = subParts[0];
          if (subParts[1] === 'designs') {
            type = 'issue';
            className = 'gfm gfm-issue';
            text = subParts[2]
              ? `${prefix}#${id}[${decodeURIComponent(subParts[2])}]`
              : `${prefix}#${id} (designs)`;
          }
        } else {
          const idMatch = cleanSub.match(/^(\d+)(\+s|\+)?$/);
          if (idMatch) {
            const id = idMatch[1];
            const suffix = idMatch[2] || '';
            type = info.kind;
            className = `gfm gfm-${info.kind}`;
            text = `${prefix}${info.sigil}${id}${suffix}`;
            if (suffix) {
              title = `Show ${info.kind.replace('_', ' ')} ${suffix === '+s' ? 'summary' : 'title'}`;
            }
          }
        }
      }

      if (text) {
        return {
          raw: rawUrl,
          type,
          href: rawUrl,
          text,
          className,
          title,
          isUrl: true,
        };
      }
    }
  }

  // Wiki page: [[Page]] or [[Title|slug]]
  const wikiMatch = src.match(/^\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/);
  if (wikiMatch) {
    const title = wikiMatch[1];
    const target = wikiMatch[2] ?? title;
    const [rawSlug, ...hashParts] = target.split('#');
    const slug = rawSlug.trim().replace(/\s+/g, '-');
    const hash = hashParts.length > 0 ? `#${hashParts.join('#')}` : '';
    return {
      raw: wikiMatch[0],
      type: 'wiki_page',
      href: `${projectBase}/-/wikis/${encodeURIComponent(slug)}${hash}`,
      text: title,
      className: 'gfm gfm-wiki_page',
      isUrl: false,
    };
  }

  // Iteration: *iteration:"title" or *iteration:123
  const iterationMatch = src.match(/^\*iteration:(?:"([^"]+)"|(\d+))/);
  if (iterationMatch) {
    const title = iterationMatch[1];
    const id = iterationMatch[2];
    return {
      raw: iterationMatch[0],
      type: 'iteration',
      href: id ? `${projectBase}/-/iterations/${id}` : `${projectBase}/-/iterations`,
      text: iterationMatch[0],
      className: 'gfm gfm-iteration',
      title,
      isUrl: false,
    };
  }

  // Alert: ^alert#123 or group/project^alert#123
  const alertRefMatch = src.match(ALERT_REF_REGEX);
  if (alertRefMatch) {
    const proj = alertRefMatch[1] ? `${cleanBaseUrl}/${alertRefMatch[1]}` : projectBase;
    return {
      raw: alertRefMatch[0],
      type: 'alert',
      href: `${proj}/-/alert_management/${alertRefMatch[2]}`,
      text: alertRefMatch[0],
      className: 'gfm gfm-alert',
      isUrl: false,
    };
  }

  // Commit comparison: sha...sha or proj@sha...sha (7-40 hex chars)
  const commitRangeMatch = src.match(COMMIT_RANGE_REGEX);
  if (commitRangeMatch) {
    const proj = commitRangeMatch[1] ? `${cleanBaseUrl}/${commitRangeMatch[1].slice(0, -1)}` : projectBase;
    return {
      raw: commitRangeMatch[0],
      type: 'commit_range',
      href: `${proj}/-/compare/${commitRangeMatch[2]}...${commitRangeMatch[3]}`,
      text: commitRangeMatch[0],
      className: 'gfm gfm-commit_range',
      isUrl: false,
    };
  }

  // Commit SHA: proj@sha or standalone sha (40 hex chars)
  const commitMatch = src.match(COMMIT_SHA_REGEX);
  if (commitMatch && (commitMatch[1] || commitMatch[2].length === 40)) {
    const proj = commitMatch[1] ? `${cleanBaseUrl}/${commitMatch[1].slice(0, -1)}` : projectBase;
    return {
      raw: commitMatch[0],
      type: 'commit',
      href: `${proj}/-/commit/${commitMatch[2]}`,
      text: commitMatch[0],
      className: 'gfm gfm-commit',
      isUrl: false,
    };
  }

  // User / group mention: @user, @group/subgroup, @all (does not swallow trailing punctuation)
  const mentionMatch = src.match(/^@([a-zA-Z0-9_](?:[a-zA-Z0-9_\-./]*[a-zA-Z0-9_\-])?)/);
  if (mentionMatch) {
    const target = mentionMatch[1];
    return {
      raw: mentionMatch[0],
      type: 'user',
      href: `${cleanBaseUrl}/${target}`,
      text: mentionMatch[0],
      className: 'gfm gfm-project_member',
      isUrl: false,
    };
  }

  // Epic: &123, group&123, group/subgroup&123
  const epicMatch = src.match(EPIC_REGEX);
  if (epicMatch) {
    const [, groupPrefix, id, suffix] = epicMatch;
    let groupBase = cleanBaseUrl;
    if (groupPrefix) {
      groupBase = `${cleanBaseUrl}/groups/${groupPrefix}`;
    } else if (cleanProject.includes('/')) {
      groupBase = `${cleanBaseUrl}/groups/${cleanProject.slice(0, cleanProject.lastIndexOf('/'))}`;
    } else if (cleanProject) {
      groupBase = `${cleanBaseUrl}/groups/${cleanProject}`;
    }
    return {
      raw: epicMatch[0],
      type: 'epic',
      href: `${groupBase}/-/epics/${id}`,
      text: epicMatch[0],
      className: 'gfm gfm-epic',
      title: suffix ? `Show epic ${suffix === '+s' ? 'summary' : 'title'}` : undefined,
      isUrl: false,
    };
  }

  // Issue / Merge request / Snippet: (#|!|$)(\d+)(\+s|\+)? with optional group/project prefix
  const itemMatch = src.match(ITEM_REGEX);
  if (itemMatch) {
    const [, projPrefix, sigil, id, suffix] = itemMatch;
    const proj = projPrefix ? `${cleanBaseUrl}/${projPrefix}` : projectBase;
    const typeMap: Record<string, { kind: string; path: string }> = {
      '#': { kind: 'issue', path: 'issues' },
      '!': { kind: 'merge_request', path: 'merge_requests' },
      $: { kind: 'snippet', path: 'snippets' },
    };
    const info = typeMap[sigil];
    return {
      raw: itemMatch[0],
      type: info.kind,
      href: `${proj}/-/${info.path}/${id}`,
      text: itemMatch[0],
      className: `gfm gfm-${info.kind}`,
      title: suffix ? `Show ${info.kind} ${suffix === '+s' ? 'summary' : 'title'}` : undefined,
      isUrl: false,
    };
  }

  // Label: ~123, ~bug, ~"feature request", ~"scoped::label", group/proj~label, /group/proj~label
  const labelMatch = src.match(LABEL_REGEX);
  if (labelMatch) {
    const [, projPrefix, , labelName] = labelMatch;
    const name = labelName ?? labelMatch[2];
    const cleanPrefix = projPrefix ? projPrefix.replace(/^\/+|\/+$/g, '') : '';
    const proj = cleanPrefix ? `${cleanBaseUrl}/${cleanPrefix}` : projectBase;
    return {
      raw: labelMatch[0],
      type: 'label',
      href: `${proj}/-/issues?label_name=${encodeURIComponent(name)}`,
      text: labelMatch[0],
      className: 'gfm gfm-label',
      isUrl: false,
    };
  }

  // Milestone: %123, %v1.23, %"milestone name", group/proj%123, /group/proj%123
  const milestoneMatch = src.match(MILESTONE_REGEX);
  if (milestoneMatch) {
    const [, projPrefix, , msName] = milestoneMatch;
    const name = msName ?? milestoneMatch[2];
    const cleanPrefix = projPrefix ? projPrefix.replace(/^\/+|\/+$/g, '') : '';
    const proj = cleanPrefix ? `${cleanBaseUrl}/${cleanPrefix}` : projectBase;
    return {
      raw: milestoneMatch[0],
      type: 'milestone',
      href: `${proj}/-/milestones`,
      text: milestoneMatch[0],
      className: 'gfm gfm-milestone',
      title: name,
      isUrl: false,
    };
  }

  return null;
}
