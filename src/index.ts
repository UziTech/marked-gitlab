import { Lexer } from 'marked';
import type { MarkedExtension, Token, Tokens } from 'marked';
import type { MarkedGitlabOptions } from './types.ts';
import { generateGitlabSlug } from './slug.ts';
import { renderColorCode, isColorCode } from './colors.ts';
import { parseGitlabReference } from './references.ts';
import type { ParseReferenceOptions } from './references.ts';
import { renderEmoji, DEFAULT_EMOJIS, EMOJI_DATA } from './emojis.ts';
import type { EmojiEntry } from './emojis.ts';

export type { MarkedGitlabOptions, ParseReferenceOptions, EmojiEntry };
export { generateGitlabSlug, renderColorCode, isColorCode, parseGitlabReference, renderEmoji, DEFAULT_EMOJIS, EMOJI_DATA };

interface CustomHeading extends Tokens.Heading {
  anchor?: string;
  displayText?: string;
}

interface CustomListItem extends Tokens.ListItem {
  inapplicable?: boolean;
}

interface CustomTableCell extends Tokens.TableCell {
  taskTableItem?: boolean;
}

interface CustomAlert extends Tokens.Generic {
  type: 'alert';
  alertType: string;
  titleTokens: Token[];
}

interface CustomTableOfContents extends Tokens.Generic {
  type: 'tableOfContents';
  headings?: Array<{ depth: number; text: string; slug: string }>;
}

interface JsonTableField {
  key: string;
  label: string;
  sortable?: boolean;
}

interface JsonTableData {
  caption?: string;
  items?: Record<string, unknown>[];
  fields?: Array<string | JsonTableField>;
  filter?: boolean;
  markdown?: boolean;
}

function escapeAlertTitleTokens(tokens: Token[]): Token[] {
  return tokens.map((t) => (t.type === 'html' ? { type: 'text', raw: t.raw, text: t.raw } as Token : t));
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function extractHeadingText(tokens: Token[], includeEmoji: boolean): string {
  let out = '';
  for (const tok of tokens) {
    if (tok.type === 'gitlabEmoji') {
      out += includeEmoji ? (tok as Tokens.Generic).emoji : '';
    } else if (tok.type === 'html') {
      // Omit raw HTML tags from heading slugs and TOC labels
    } else if (tok.type === 'inlineMath') {
      out += (tok as Tokens.Generic).math;
    } else if (
      tok.type === 'codespan'
      || tok.type === 'escape'
      || tok.type === 'gitlabReference'
      || tok.type === 'gitlabMedia'
      || tok.type === 'image'
    ) {
      out += (tok as Tokens.Generic).text;
    } else if ('tokens' in tok && Array.isArray(tok.tokens)) {
      out += extractHeadingText(tok.tokens, includeEmoji);
    } else if ('text' in tok && typeof tok.text === 'string') {
      out += tok.text;
    }
  }
  return out;
}

function renderToc(headings: Array<{ depth: number; text: string; slug: string }>): string {
  if (headings.length === 0) {
    return '';
  }

  let html = '<ul class="section-nav">\n';
  const stack: number[] = [headings[0].depth];

  for (let i = 0; i < headings.length; i++) {
    const { depth, text, slug } = headings[i];
    const currentDepth = stack[stack.length - 1];

    if (depth > currentDepth) {
      html += '\n<ul>\n';
      stack.push(depth);
    } else if (depth < currentDepth) {
      while (stack.length > 1 && stack[stack.length - 1] > depth) {
        html += '</li>\n</ul>\n';
        stack.pop();
      }
      html += '</li>\n';
    } else if (i > 0) {
      html += '</li>\n';
    }

    html += `<li><a href="#${slug}">${escapeHtml(text)}</a>`;
  }

  while (stack.length > 1) {
    html += '</li>\n</ul>\n';
    stack.pop();
  }
  html += '</li>\n</ul>\n';

  return html;
}

function isNonTermLine(line: string): boolean {
  return (
    line.trim() === ''
    || /^ {0,3}(?:#{1,6}(?:[ \t]|$)|>|`{3,}|~{3,}|(?:---+|\*\*\*+|___+)[ \t]*$|[-*+][ \t]+|\d+[.)][ \t]+|:[ \t]+)/.test(line)
    || /^\|/.test(line)
  );
}

function isBlockStartLine(text: string): boolean {
  return /^ {0,3}(?:#{1,6}(?:[ \t]|$)|>|`{3,}|~{3,}|[-*+][ \t]+|\d+[.)][ \t]+)/.test(text);
}

function parseMediaLink(src: string): {
  raw: string;
  text: string;
  href: string;
  title: string | null;
  dimSpec?: string;
} | null {
  if (!src.startsWith('![')) return null;

  let i = 2;
  let bracketDepth = 1;
  while (i < src.length && bracketDepth > 0) {
    if (src[i] === '\\' && i + 1 < src.length) {
      i += 2;
      continue;
    }
    if (src[i] === '[') bracketDepth++;
    else if (src[i] === ']') bracketDepth--;
    i++;
  }
  if (bracketDepth !== 0 || src[i] !== '(') return null;

  const text = src.slice(2, i - 1);
  i++;
  const destStart = i;
  let parenDepth = 1;
  while (i < src.length && parenDepth > 0) {
    if (src[i] === '\\' && i + 1 < src.length) {
      i += 2;
      continue;
    }
    if (src[i] === '(') parenDepth++;
    else if (src[i] === ')') parenDepth--;
    i++;
  }
  if (parenDepth !== 0) return null;

  let href = src.slice(destStart, i - 1).trim();
  let title: string | null = null;
  const titleMatch = href.match(/^(.*?)\s+["'](.*?)["']$/);
  if (titleMatch) {
    href = titleMatch[1];
    title = titleMatch[2];
  }

  let end = i;
  let dimSpec: string | undefined;
  const attrMatch = src.slice(i).match(/^\{([a-zA-Z0-9%=\s]+)\}/);
  if (attrMatch) {
    dimSpec = attrMatch[1];
    end += attrMatch[0].length;
  }

  return {
    raw: src.slice(0, end),
    text,
    href,
    title,
    dimSpec,
  };
}

function replaceIncludesOutsideFences(markdown: string, includeHandler: (file: string) => string | undefined): string {
  const lines = markdown.match(/[^\r\n]*\r?\n|[^\r\n]+/g);
  if (!lines) return markdown;

  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  return lines.map((line) => {
    const bare = line.replace(/\r?\n$/, '');
    if (inFence) {
      const closeMatch = bare.match(new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`));
      if (closeMatch) {
        inFence = false;
      }
      return line;
    }

    const openMatch = bare.match(/^ {0,3}(`{3,}|~{3,})/);
    if (openMatch) {
      inFence = true;
      fenceChar = openMatch[1][0];
      fenceLen = openMatch[1].length;
      return line;
    }

    const incMatch = bare.match(/^::include\{file=([^}]+)\}[ \t]*$/);
    if (incMatch) {
      return includeHandler(incMatch[1]) ?? line;
    }
    return line;
  }).join('');
}

const VIDEO_EXTENSIONS = new Set(['.mp4', '.m4v', '.mov', '.webm', '.ogv', '.3gp']);
const AUDIO_EXTENSIONS = new Set(['.mp3', '.oga', '.ogg', '.spx', '.wav']);
const ALERT_TYPES = new Set(['note', 'tip', 'important', 'caution', 'warning']);
const PASSTHROUGH_DIAGRAM_TYPES = new Set(['mermaid', 'plantuml', 'puml', 'geojson', 'topojson', 'stl']);
const KROKI_DIAGRAM_TYPES = new Set([
  'graphviz', 'dot', 'd2', 'ditaa', 'erd', 'nomnoml', 'svgbob', 'umlet',
  'vega', 'vegalite', 'wavedrom', 'c4plantuml', 'bpmn', 'bytefield', 'dbml',
  'excalidraw', 'pikchr', 'structurizr', 'symbolator', 'tikz', 'wireviz',
  'blockdiag', 'seqdiag', 'actdiag', 'nwdiag', 'packetdiag', 'rackdiag',
]);

const URL_RESOURCES = 'issues|work_items|merge_requests|epics|snippets|wikis|commit|compare|milestones|alert_management|security\\/vulnerabilities';
const BRACKET_REF_KINDS = 'issue|epic|work_item|cadence|vulnerability|feature_flag|contact|wiki_page';
const PROJ_PATH_SRC = '(?:[a-zA-Z0-9_\\-.]+\\/)+[a-zA-Z0-9_\\-.]+';

export default function markedGitlab(options: MarkedGitlabOptions = {}): MarkedExtension {
  const {
    baseUrl = 'https://gitlab.com',
    project = '',
    alerts = true,
    multilineBlockquotes = true,
    colorChips = true,
    descriptionLists = true,
    inlineDiffs = true,
    tableOfContents = true,
    headingAnchors = true,
    taskLists = true,
    taskTables = true,
    externalIssueTracker = false,
    references = true,
    multimedia = true,
    diagrams = true,
    suggestions = true,
    math = true,
    jsonTables = true,
    glql = true,
    frontMatter = true,
    footnotes = true,
    placeholders = {},
    emojis = true,
    includeHandler,
  } = options;

  const baseOrigin = baseUrl.replace(/\/+$/, '').replace(/^(https?:\/\/[^/]+).*$/i, '$1');
  const escapedOrigin = baseOrigin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const trackerPart = externalIssueTracker ? '|[A-Z]{2,}[A-Z0-9_]*-\\d+' : '';
  const refEscStartRegex = new RegExp(
    `\\\\(?:[@#!~$%&^]|\\[(?:${BRACKET_REF_KINDS}):|[A-Z]{2,}[A-Z0-9_]*-\\d+|\\/?${PROJ_PATH_SRC}[>~%#!$&^])`,
  );
  const refEscMatchRegex = new RegExp(
    `^\\\\(\\^alert#\\d+|[@#!~$%&]|\\[(?:${BRACKET_REF_KINDS}):[^\\]]+\\]|[A-Z]{2,}[A-Z0-9_]*-\\d+|\\/?${PROJ_PATH_SRC}[>~%#!$&^])`,
  );
  const refSigilStartRegex = new RegExp(
    `[@#!~$%&^]|\\[(?:${BRACKET_REF_KINDS}):|\\[\\[|\\*iteration:${trackerPart}|\\/?${PROJ_PATH_SRC}>|${escapedOrigin}(?:\\/[a-zA-Z0-9_\\-.]+)+\\/(?:-\\/)?(?:${URL_RESOURCES})`,
    'i',
  );

  const extensions: NonNullable<MarkedExtension['extensions']> = [];

  // Front matter extension (only at the very top of the document with matching delimiters)
  if (frontMatter) {
    extensions.push({
      name: 'frontMatter',
      level: 'block',
      tokenizer(src, tokens) {
        if (this.lexer.state.inBlockquote || tokens.length > 0) {
          return;
        }
        const match = src.match(/^(---|\+\+\+|;;;)([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)\r?\n\1(?:\r?\n|$)/);
        if (match) {
          const delim = match[1];
          const lang = match[2] || (delim === '---' ? 'yaml' : delim === '+++' ? 'toml' : 'json');
          return {
            type: 'frontMatter',
            raw: match[0],
            lang,
            content: match[3],
          };
        }
      },
      renderer(token: Tokens.Generic) {
        return `<pre class="gl-front-matter" data-lang="${token.lang}"><code>${escapeHtml(token.content)}</code></pre>\n`;
      },
    });
  }

  // Multiline blockquotes extension: >>> (supports 0-3 leading spaces, 4+ fences, and ignores >>> inside code fences)
  if (multilineBlockquotes) {
    extensions.push({
      name: 'multilineBlockquote',
      level: 'block',
      start(src) {
        return src.search(/^ {0,3}>{3,}/m);
      },
      tokenizer(src) {
        const openMatch = src.match(
          /^ {0,3}(>{3,})[ \t]*(?:\[!([a-zA-Z]+)\](?:[ \t]+([^\r\n]*))?)?[ \t]*\r?\n/,
        );
        if (!openMatch) {
          return;
        }

        const openLen = openMatch[1].length;
        const alertType = openMatch[2]?.toLowerCase();
        const alertTitle = openMatch[3]?.trim();
        const rest = src.slice(openMatch[0].length);
        const lines = rest.match(/[^\r\n]*\r?\n|[^\r\n]+/g) ?? [];
        const closeRegex = new RegExp(`^ {0,3}>{${openLen},}[ \\t]*$`);

        let inFence = false;
        let fenceChar = '';
        let fenceLen = 0;
        let contentEnd = lines.length;
        let rawEnd = lines.length;

        for (let i = 0; i < lines.length; i++) {
          const bare = lines[i].replace(/\r?\n$/, '');
          if (inFence) {
            if (new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`).test(bare)) {
              inFence = false;
            }
            continue;
          }
          const fenceOpen = bare.match(/^ {0,3}(`{3,}|~{3,})/);
          if (fenceOpen) {
            inFence = true;
            fenceChar = fenceOpen[1][0];
            fenceLen = fenceOpen[1].length;
            continue;
          }
          if (closeRegex.test(bare)) {
            contentEnd = i;
            rawEnd = i + 1;
            break;
          }
        }

        const content = lines.slice(0, contentEnd).join('');
        const raw = openMatch[0] + lines.slice(0, rawEnd).join('');

        if (alerts && alertType && ALERT_TYPES.has(alertType)) {
          const defaultTitle = alertType.charAt(0).toUpperCase() + alertType.slice(1);
          const titleTokens: Token[] = alertTitle
            ? this.lexer.inlineTokens(alertTitle)
            : [{ type: 'text', raw: defaultTitle, text: defaultTitle }];
          const tokens: Token[] = [];
          this.lexer.blockTokens(content, tokens);
          return {
            type: 'alert',
            raw,
            alertType,
            titleTokens,
            tokens,
          };
        }

        const tokens: Token[] = [];
        this.lexer.blockTokens(content, tokens);
        return {
          type: 'multilineBlockquote',
          raw,
          tokens,
        };
      },
      renderer(token: Tokens.Generic) {
        return `<blockquote>\n${this.parser.parse(token.tokens!)}\n</blockquote>\n`;
      },
    });
  }

  // Alert extension
  if (alerts) {
    extensions.push({
      name: 'alert',
      level: 'block',
      renderer(token: Tokens.Generic) {
        const titleHtml = this.parser.parseInline(escapeAlertTitleTokens((token as CustomAlert).titleTokens));
        return `<div class="markdown-alert markdown-alert-${token.alertType}">\n<p class="markdown-alert-title">${titleHtml}</p>\n${this.parser.parse(token.tokens!)}</div>\n`;
      },
    });
  }

  // Description lists extension (supports multiple <dt>, leading spaces before :, multi-line & multi-paragraph <dd>)
  if (descriptionLists) {
    extensions.push({
      name: 'descriptionList',
      level: 'block',
      start(src) {
        return src.search(/\r?\n {0,3}:[ \t]+/);
      },
      tokenizer(src) {
        const lines = src.match(/[^\r\n]*\r?\n|[^\r\n]+/g)!;

        const items: Array<{
          termTokens: Token[][];
          descriptions: Array<{ isBlock: boolean; tokens: Token[] }>;
        }> = [];

        let pos = 0;
        const descMarker = /^ {0,3}:[ \t]+/;

        while (pos < lines.length) {
          let cursor = pos;
          const terms: string[] = [];

          while (cursor < lines.length && !isNonTermLine(lines[cursor].replace(/\r?\n$/, ''))) {
            terms.push(lines[cursor].replace(/\r?\n$/, '').trim());
            cursor++;
          }
          if (terms.length === 0) break;

          // Allow one blank line between term(s) and first description
          if (cursor < lines.length && lines[cursor].trim() === '') {
            cursor++;
          }

          if (cursor >= lines.length || !descMarker.test(lines[cursor])) {
            break;
          }

          const descriptions: Array<{ isBlock: boolean; tokens: Token[] }> = [];
          while (cursor < lines.length && descMarker.test(lines[cursor])) {
            const firstLine = lines[cursor].replace(/\r?\n$/, '').replace(descMarker, '');
            cursor++;
            const bodyLines: string[] = [firstLine];
            let sawBlank = false;

            while (cursor < lines.length) {
              const bare = lines[cursor].replace(/\r?\n$/, '');
              if (descMarker.test(bare)) {
                break;
              }
              if (bare.trim() === '') {
                let look = cursor + 1;
                while (look < lines.length && lines[look].trim() === '') {
                  look++;
                }
                if (look < lines.length && descMarker.test(lines[look])) {
                  cursor = look;
                  sawBlank = true;
                  break;
                }
                if (look < lines.length && /^ {2,}/.test(lines[look])) {
                  while (cursor < look) {
                    bodyLines.push('');
                    cursor++;
                  }
                  sawBlank = false;
                  continue;
                }
                sawBlank = true;
                break;
              }
              if (/^ {2,}/.test(bare)) {
                bodyLines.push(bare.replace(/^ {1,4}/, ''));
                cursor++;
                continue;
              }
              // Unindented non-blank line: stop if it starts a new term before another `: ` line
              let nextNonBlank = cursor + 1;
              while (nextNonBlank < lines.length && lines[nextNonBlank].trim() === '') {
                nextNonBlank++;
              }
              if (nextNonBlank < lines.length && descMarker.test(lines[nextNonBlank])) {
                break;
              }
              bodyLines.push(bare);
              cursor++;
            }

            const body = bodyLines.join('\n').trim();
            const isBlock = /\n[ \t]*\n/.test(body) || isBlockStartLine(body);
            if (isBlock) {
              const blockTokens: Token[] = [];
              this.lexer.blockTokens(body, blockTokens);
              descriptions.push({ isBlock: true, tokens: blockTokens });
            } else {
              descriptions.push({ isBlock: false, tokens: this.lexer.inlineTokens(body) });
            }

            if (sawBlank && (cursor >= lines.length || !descMarker.test(lines[cursor]))) {
              break;
            }
          }

          items.push({
            termTokens: terms.map((term) => this.lexer.inlineTokens(term)),
            descriptions,
          });
          pos = cursor;

          // Consume a blank line only if another description-list item follows
          while (pos < lines.length && lines[pos].trim() === '') {
            let look = pos + 1;
            while (look < lines.length && !isNonTermLine(lines[look].replace(/\r?\n$/, ''))) {
              look++;
            }
            if (look < lines.length && lines[look].trim() === '') {
              look++;
            }
            if (look > pos + 1 && look < lines.length && descMarker.test(lines[look])) {
              pos++;
            } else {
              break;
            }
          }
        }

        if (items.length === 0) return;

        return {
          type: 'descriptionList',
          raw: lines.slice(0, pos).join(''),
          items,
        };
      },
      renderer(token: Tokens.Generic) {
        let html = '<dl>\n';
        for (const item of token.items) {
          for (const termTokens of item.termTokens) {
            html += `<dt>${this.parser.parseInline(termTokens)}</dt>\n`;
          }
          for (const desc of item.descriptions) {
            const content = desc.isBlock
              ? this.parser.parse(desc.tokens)
              : this.parser.parseInline(desc.tokens);
            html += `<dd>${content}</dd>\n`;
          }
        }
        html += '</dl>\n';
        return html;
      },
    });
  }

  // Inline diffs extension (preserves intentional leading/trailing whitespace)
  if (inlineDiffs) {
    extensions.push({
      name: 'inlineDiff',
      level: 'inline',
      start(src) {
        return src.search(/[{\[](?:\+|-)/);
      },
      tokenizer(src) {
        const match = src.match(/^(?:\{\+([\s\S]*?)\+\}|\[\+([\s\S]*?)\+\]|\{-([\s\S]*?)-\}|\[-([\s\S]*?)-\])/);
        if (match) {
          const isAddition = match[1] !== undefined || match[2] !== undefined;
          const text = match[1] ?? match[2] ?? match[3] ?? match[4];
          return {
            type: 'inlineDiff',
            raw: match[0],
            diffType: isAddition ? 'addition' : 'deletion',
            text,
            tokens: this.lexer.inlineTokens(text),
          };
        }
      },
      renderer(token: Tokens.Generic) {
        return `<span class="idiff left right ${token.diffType}">${this.parser.parseInline(token.tokens!)}</span>`;
      },
    });
  }

  // Table of contents extension (case-insensitive, allows 0-3 leading spaces)
  if (tableOfContents) {
    extensions.push({
      name: 'tableOfContents',
      level: 'block',
      start(src) {
        return src.search(/^ {0,3}(?:\[\[_TOC_\]\]|\[TOC\])[ \t]*(?:\r?\n|$)/im);
      },
      tokenizer(src) {
        const match = src.match(/^ {0,3}(?:\[\[_TOC_\]\]|\[TOC\])[ \t]*(?:\r?\n|$)/i);
        if (match) {
          return {
            type: 'tableOfContents',
            raw: match[0],
            headings: [],
          };
        }
      },
      renderer(token: Tokens.Generic) {
        return renderToc((token as CustomTableOfContents).headings!);
      },
    });
  }

  // Inline math extension (GLFM delimiters only: $`...`$, $$...$$, and strict single-$ boundaries)
  if (math) {
    extensions.push({
      name: 'inlineMath',
      level: 'inline',
      start(src) {
        for (let i = src.indexOf('$'); i !== -1; i = src.indexOf('$', i + 1)) {
          if (i === 0 || !/[a-zA-Z0-9_\\]/.test(src[i - 1])) {
            return i;
          }
        }
      },
      tokenizer(src, tokens) {
        if (tokens.length > 0 && /[a-zA-Z0-9_\\$]$/.test(tokens[tokens.length - 1].raw)) {
          return;
        }
        const match = src.match(/^(?:\$`([^`]+)`\$|\$\$([^$\r\n]+)\$\$|\$(?![ \t])([^$\r\n]+?)(?<![ \t])\$(?!\d))/);
        if (match) {
          const isDisplay = match[2] !== undefined;
          const mathExpr = match[1] ?? match[2] ?? match[3];
          return {
            type: 'inlineMath',
            raw: match[0],
            math: mathExpr,
            display: isDisplay,
          };
        }
      },
      renderer(token: Tokens.Generic) {
        const style = token.display ? 'display' : 'inline';
        return `<span class="gl-math-inline" data-math-style="${style}">${escapeHtml(token.math)}</span>`;
      },
    });

    // Display math: $$...$$ block
    extensions.push({
      name: 'displayMath',
      level: 'block',
      start(src) {
        return src.search(/^[ \t]*\$\$/m);
      },
      tokenizer(src) {
        const match = src.match(
          /^[ \t]*(?:\$\$[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*\$\$|\$\$([^$\r\n]+)\$\$)[ \t]*(?:\r?\n|$)/,
        );
        if (match) {
          const mathExpr = (match[1] ?? match[2]).trim();
          return {
            type: 'displayMath',
            raw: match[0],
            math: mathExpr,
          };
        }
      },
      renderer(token: Tokens.Generic) {
        return `<div class="gl-math-block" data-math-style="display">${escapeHtml(token.math)}</div>\n`;
      },
    });
  }

  // GitLab multimedia extension (image syntax only: video, audio, and dimensioned images)
  if (multimedia) {
    extensions.push({
      name: 'gitlabMedia',
      level: 'inline',
      start(src) {
        const idx = src.indexOf('![');
        return idx === -1 ? undefined : idx;
      },
      tokenizer(src) {
        const parsed = parseMediaLink(src);
        if (!parsed) return;

        const cleanPath = parsed.href.split(/[?#]/)[0].toLowerCase();
        const ext = cleanPath.slice(cleanPath.lastIndexOf('.'));
        const isVideo = VIDEO_EXTENSIONS.has(ext);
        const isAudio = AUDIO_EXTENSIONS.has(ext);

        let dimensions: { width?: string; height?: string } | undefined;
        if (parsed.dimSpec) {
          dimensions = {};
          const w = parsed.dimSpec.match(/width=(\d+(?:px|%)?)/);
          if (w) {
            dimensions.width = w[1].replace(/px$/, '');
          }
          const h = parsed.dimSpec.match(/height=(\d+(?:px|%)?)/);
          if (h) {
            dimensions.height = h[1].replace(/px$/, '');
          }
        }

        if (isVideo || isAudio || dimensions) {
          return {
            type: 'gitlabMedia',
            raw: parsed.raw,
            mediaType: isVideo ? 'video' : isAudio ? 'audio' : 'image',
            href: parsed.href,
            title: parsed.title,
            text: parsed.text,
            dimensions,
          };
        }
      },
      renderer(token: Tokens.Generic) {
        const titleAttr = token.title ? ` title="${escapeHtml(token.title)}"` : '';
        const dims = token.dimensions as { width?: string; height?: string } | undefined;
        let dimAttrs = '';
        if (dims?.width) {
          dimAttrs += ` width="${escapeHtml(dims.width)}"`;
        }
        if (dims?.height) {
          dimAttrs += ` height="${escapeHtml(dims.height)}"`;
        }

        if (token.mediaType === 'video') {
          const mediaTitle = token.title || token.text;
          return `<span class="media-container video-container"><video src="${escapeHtml(token.href)}" controls preload="metadata" class="gl-rounded-lg" data-setup="{}" data-title="${escapeHtml(mediaTitle)}"${titleAttr}${dimAttrs}><a href="${escapeHtml(token.href)}">${escapeHtml(token.text)}</a></video></span>`;
        }

        if (token.mediaType === 'audio') {
          const mediaTitle = token.title || token.text;
          return `<span class="media-container audio-container"><audio src="${escapeHtml(token.href)}" controls data-setup="{}" data-title="${escapeHtml(mediaTitle)}"${titleAttr}><a href="${escapeHtml(token.href)}">${escapeHtml(token.text)}</a></audio></span>`;
        }

        return `<img src="${escapeHtml(token.href)}" alt="${escapeHtml(token.text)}"${titleAttr}${dimAttrs}>`;
      },
    });
  }

  // Placeholders inline extension: %{KEY} (skips code blocks and inline code spans automatically)
  if (placeholders && typeof placeholders === 'object' && Object.keys(placeholders).length > 0) {
    extensions.push({
      name: 'gitlabPlaceholder',
      level: 'inline',
      start(src) {
        const idx = src.indexOf('%{');
        return idx === -1 ? undefined : idx;
      },
      tokenizer(src) {
        const match = src.match(/^%\{([a-zA-Z0-9_]+)\}/);
        if (match && Object.hasOwn(placeholders, match[1])) {
          return {
            type: 'text',
            raw: match[0],
            text: placeholders[match[1]],
          };
        }
      },
    });
  }

  // GitLab references extension
  if (references) {
    extensions.push({
      name: 'gitlabReference',
      level: 'inline',
      start(src) {
        const escIdx = src.search(refEscStartRegex);
        const sigilIdx = src.search(refSigilStartRegex);

        let earliest = -1;
        if (escIdx !== -1) {
          earliest = escIdx;
        }
        if (sigilIdx !== -1) {
          const before = src.slice(0, sigilIdx);
          const projMatch = before.match(/(?:^|[\s(])(\/?(?:[a-zA-Z0-9_\-.]+\/)*[a-zA-Z0-9_\-.]+)$/);
          const startIdx = projMatch ? sigilIdx - projMatch[1].length : sigilIdx;
          if (earliest === -1 || startIdx < earliest) {
            earliest = startIdx;
          }
        }

        const commitRangeIdx = src.search(/\b[0-9a-f]{7,40}\.\.\.[0-9a-f]{7,40}\b/i);
        if (commitRangeIdx !== -1 && (earliest === -1 || commitRangeIdx < earliest)) {
          earliest = commitRangeIdx;
        }

        const commitIdx = src.search(/\b[0-9a-f]{40}\b/i);
        if (commitIdx !== -1 && (earliest === -1 || commitIdx < earliest)) {
          earliest = commitIdx;
        }

        return earliest === -1 ? undefined : earliest;
      },
      tokenizer(src, tokens) {
        if (this.lexer.state.inLink) {
          return;
        }
        if (tokens.length > 0 && /[a-zA-Z0-9_]$/.test(tokens[tokens.length - 1].raw)) {
          return;
        }

        const escaped = src.match(refEscMatchRegex);
        if (escaped) {
          return {
            type: 'text',
            raw: escaped[0],
            text: escaped[0].slice(1),
          };
        }

        const ref = parseGitlabReference(src, baseUrl, project, { externalIssueTracker });
        if (ref) {
          return {
            type: 'gitlabReference',
            raw: ref.raw,
            refType: ref.type,
            href: ref.href,
            text: ref.text,
            className: ref.className,
            title: ref.title,
            isUrl: ref.isUrl,
          };
        }
      },
      renderer(token: Tokens.Generic) {
        const titleAttr = token.title ? ` title="${escapeHtml(token.title)}"` : '';
        const refTypeAttr = ` data-reference-type="${escapeHtml(token.refType)}"`;
        const originalAttr = ` data-original="${escapeHtml(token.raw)}"`;
        const linkAttr = ` data-link="${token.isUrl ? 'true' : 'false'}"`;
        return `<a href="${escapeHtml(token.href)}" class="${token.className}"${refTypeAttr}${originalAttr}${linkAttr}${titleAttr}>${escapeHtml(token.text)}</a>`;
      },
    });
  }

  // Emoji extension (includes hyphens for :-1:, :t-rex:, :e-mail:, :non-potable_water:)
  if (emojis) {
    extensions.push({
      name: 'gitlabEmoji',
      level: 'inline',
      start(src) {
        return src.search(/:[a-zA-Z0-9_+-]+:/);
      },
      tokenizer(src) {
        const match = src.match(/^:([a-zA-Z0-9_+-]+):/);
        if (match) {
          const custom = typeof emojis === 'object' ? emojis : undefined;
          const rendered = renderEmoji(match[1], custom);
          if (rendered) {
            return {
              type: 'gitlabEmoji',
              raw: match[0],
              name: match[1],
              emoji: custom?.[match[1]] ?? EMOJI_DATA[match[1]].e,
              html: rendered,
            };
          }
        }
      },
      renderer(token: Tokens.Generic) {
        return token.html;
      },
    });
  }

  // Footnote extensions (no whitespace in identifiers, multi-paragraph definitions, unique repeat refs, omit unreferenced defs)
  if (footnotes) {
    extensions.push({
      name: 'footnoteRef',
      level: 'inline',
      start(src) {
        const idx = src.indexOf('[^');
        return idx === -1 ? undefined : idx;
      },
      tokenizer(src) {
        const match = src.match(/^\[\^([^\s\]]+)\]/);
        if (match) {
          return {
            type: 'footnoteRef',
            raw: match[0],
            identifier: match[1],
          };
        }
      },
      renderer(token: Tokens.Generic) {
        const id = escapeHtml(token.identifier);
        const refId = escapeHtml(token.refId);
        return `<sup class="footnote-ref"><a href="#fn-${id}" id="${refId}" data-footnote-ref>${token.index}</a></sup>`;
      },
    });

    extensions.push({
      name: 'footnoteDef',
      level: 'block',
      start(src) {
        return src.search(/^ {0,3}\[\^[^\s\]]+\]:/m);
      },
      tokenizer(src) {
        const headMatch = src.match(/^ {0,3}\[\^([^\s\]]+)\]:(?:[ \t]+([^\r\n]*))?(?:\r?\n|$)/);
        if (!headMatch) return;

        const identifier = headMatch[1];
        const bodyLines: string[] = headMatch[2] ? [headMatch[2]] : [];
        const rest = src.slice(headMatch[0].length);
        const lines = rest.match(/[^\r\n]*\r?\n|[^\r\n]+/g) ?? [];
        let cursor = 0;

        while (cursor < lines.length) {
          const bare = lines[cursor].replace(/\r?\n$/, '');
          if (bare.trim() === '') {
            let look = cursor + 1;
            while (look < lines.length && lines[look].trim() === '') {
              look++;
            }
            if (look < lines.length && /^ {2,}/.test(lines[look])) {
              while (cursor < look) {
                bodyLines.push('');
                cursor++;
              }
              continue;
            }
            break;
          }
          if (/^ {2,}/.test(bare)) {
            bodyLines.push(bare.replace(/^ {1,4}/, ''));
            cursor++;
            continue;
          }
          if (/^ {0,3}\[\^[^\s\]]+\]:/.test(bare)) {
            break;
          }
          bodyLines.push(bare);
          cursor++;
        }

        const tokens: Token[] = [];
        this.lexer.blockTokens(bodyLines.join('\n').trim(), tokens);
        return {
          type: 'footnoteDef',
          raw: headMatch[0] + lines.slice(0, cursor).join(''),
          identifier,
          tokens,
        };
      },
      renderer() {
        return '';
      },
    });

    extensions.push({
      name: 'footnoteSection',
      level: 'block',
      renderer(token: Tokens.Generic) {
        const defs = token.definitions as Map<string, { tokens: Token[] }>;
        const order = token.order as Map<string, number>;
        const backrefs = token.backrefs as Map<string, string[]>;

        let html = '<section class="footnotes" data-footnotes>\n<ol>\n';
        for (const [id, index] of order.entries()) {
          const def = defs.get(id)!;
          const refs = backrefs.get(id)!;
          const backrefHtml = refs.map((refId, idx) => {
            const sup = idx > 0 ? `<sup>${idx + 1}</sup>` : '';
            return `<a href="#${escapeHtml(refId)}" class="footnote-backref" data-footnote-backref aria-label="Back to reference ${index}">↩${sup}</a>`;
          }).join(' ');
          const rendered = this.parser.parse(def.tokens);
          const body = rendered.endsWith('</p>\n')
            ? `${rendered.slice(0, -5)} ${backrefHtml}</p>\n`
            : `${rendered}<p>${backrefHtml}</p>\n`;
          html += `<li id="fn-${escapeHtml(id)}">\n${body}</li>\n`;
        }
        html += '</ol>\n</section>\n';
        return html;
      },
    });
  }

  return {
    extensions,
    hooks: {
      preprocess(markdown: string) {
        let text = markdown;

        // Front matter strip if disabled (only at top of document with matching delimiters)
        if (!frontMatter) {
          text = text.replace(/^(---|\+\+\+|;;;)[a-zA-Z0-9_-]*\r?\n[\s\S]*?\r?\n\1(?:\r?\n|$)/, '');
        }

        // Include directive (skip inside fenced code blocks)
        if (includeHandler) {
          text = replaceIncludesOutsideFences(text, includeHandler);
        }

        return text;
      },
      processAllTokens(tokens: Token[]) {
        const slugCounts = new Map<string, number>();
        const currentHeadings: Array<{ depth: number; text: string; slug: string }> = [];
        const footnoteDefinitions = new Map<string, { tokens: Token[] }>();
        const footnoteOrder = new Map<string, number>();
        const footnoteBackrefs = new Map<string, string[]>();
        let footnoteCounter = 0;

        if (footnotes) {
          const collectDefs = (toks: Token[]) => {
            for (const tok of toks) {
              if (tok.type === 'footnoteDef') {
                const ft = tok as Tokens.Generic;
                footnoteDefinitions.set(ft.identifier, { tokens: ft.tokens! });
              }
              if ('tokens' in tok && Array.isArray(tok.tokens)) {
                collectDefs(tok.tokens);
              }
              if ('items' in tok && Array.isArray(tok.items)) {
                collectDefs(tok.items);
              }
            }
          };
          collectDefs(tokens);
        }

        const walk = (toks: Token[]) => {
          for (let i = 0; i < toks.length; i++) {
            const tok = toks[i];

            // Heading anchor slug computation (from rendered text, excluding emojis/HTML)
            if (tok.type === 'heading') {
              const h = tok as CustomHeading;
              const slugText = extractHeadingText(h.tokens, false);
              const displayText = extractHeadingText(h.tokens, true);
              const slug = generateGitlabSlug(slugText, slugCounts);
              h.anchor = slug;
              h.displayText = displayText;
              currentHeadings.push({ depth: h.depth, text: displayText, slug });
            }

            // Footnote reference validation, numbering, and unique repeat IDs
            if (footnotes && tok.type === 'footnoteRef') {
              const ft = tok as Tokens.Generic;
              if (!footnoteDefinitions.has(ft.identifier)) {
                toks[i] = { type: 'text', raw: ft.raw, text: ft.raw } as Token;
                continue;
              }
              if (!footnoteOrder.has(ft.identifier)) {
                footnoteCounter++;
                footnoteOrder.set(ft.identifier, footnoteCounter);
                footnoteBackrefs.set(ft.identifier, []);
              }
              const refs = footnoteBackrefs.get(ft.identifier)!;
              const occ = refs.length + 1;
              const refId = occ === 1 ? `fnref-${ft.identifier}` : `fnref-${ft.identifier}-${occ}`;
              refs.push(refId);
              ft.index = footnoteOrder.get(ft.identifier);
              ft.refId = refId;
            }

            // Standard blockquote alerts conversion: > [!note]
            if (alerts && tok.type === 'blockquote' && (tok as Tokens.Blockquote).tokens?.length) {
              const bq = tok as Tokens.Blockquote;
              const first = bq.tokens[0];
              if (first?.type === 'paragraph' && typeof first.text === 'string') {
                const m = first.text.match(/^\[!([a-zA-Z]+)\](?:[ \t]+([^\n]*))?(?:\r?\n|$)?/);
                if (m && ALERT_TYPES.has(m[1].toLowerCase())) {
                  const alertType = m[1].toLowerCase();
                  const defaultTitle = alertType.charAt(0).toUpperCase() + alertType.slice(1);
                  const customTitle = m[2]?.trim();
                  const remainingText = first.text.slice(m[0].length);

                  const alertToken = tok as unknown as CustomAlert;
                  alertToken.type = 'alert';
                  alertToken.alertType = alertType;
                  alertToken.titleTokens = customTitle
                    ? Lexer.lexInline(customTitle, this.options)
                    : [{ type: 'text', raw: defaultTitle, text: defaultTitle }];

                  if (!remainingText.trim()) {
                    bq.tokens.shift();
                  } else {
                    first.text = remainingText;
                    first.raw = first.raw.replace(m[0], '');
                    first.tokens = Lexer.lexInline(remainingText, this.options);
                  }
                }
              }
            }

            // Inapplicable task list item: [~] (strip marker ONLY from first token, never nested sublists)
            if (taskLists && tok.type === 'list_item') {
              const li = tok as CustomListItem;
              if (/^\[~\](?:[ \t\r\n]|$)/.test(li.text)) {
                li.inapplicable = true;
                li.task = true;
                li.text = li.text.replace(/^\[~\][ \t]?/, '');
                const first = li.tokens[0];
                if (first && (first.type === 'text' || first.type === 'paragraph')) {
                  first.text = first.text.replace(/^\[~\][ \t]?/, '');
                  first.raw = first.raw.replace(/^\[~\][ \t]?/, '');
                  if ('tokens' in first && Array.isArray(first.tokens) && first.tokens[0]) {
                    const lead = first.tokens[0] as Tokens.Generic;
                    lead.text = lead.text.replace(/^\[~\][ \t]?/, '');
                    lead.raw = lead.raw.replace(/^\[~\][ \t]?/, '');
                  }
                }
              }
            }

            // Task list checkboxes in table body cells only: | [x] | or | [ ] | or | [~] |
            if (taskTables && tok.type === 'table') {
              const table = tok as Tokens.Table;
              for (const row of table.rows) {
                for (const cell of row) {
                  if (cell.tokens?.length === 1 && cell.tokens[0]?.type === 'text') {
                    const match = cell.tokens[0].text.match(/^[ \t]*\[([ ~xX])\][ \t]*$/);
                    if (match) {
                      const mark = match[1].toLowerCase();
                      const checked = mark === 'x' ? ' checked' : '';
                      const inapp = mark === '~' ? ' data-inapplicable="true"' : '';
                      const checkboxHtml = `<input type="checkbox" disabled class="task-list-item-checkbox"${checked}${inapp}> `;
                      (cell as CustomTableCell).taskTableItem = true;
                      cell.tokens = [
                        {
                          type: 'html',
                          raw: checkboxHtml,
                          text: checkboxHtml,
                          block: false,
                        } as Token,
                      ];
                    }
                  }
                }
              }
            }

            // Nested tokens
            if ('tokens' in tok && Array.isArray(tok.tokens)) {
              walk(tok.tokens);
            }
            if ('items' in tok && Array.isArray(tok.items)) {
              walk(tok.items);
            }
          }
        };

        walk(tokens);

        // Assign headings to tableOfContents tokens
        const assignToc = (toks: Token[]) => {
          for (const tok of toks) {
            if (tok.type === 'tableOfContents') {
              (tok as CustomTableOfContents).headings = currentHeadings;
            }
            if ('tokens' in tok && Array.isArray(tok.tokens)) {
              assignToc(tok.tokens);
            }
          }
        };
        assignToc(tokens);

        // Append footnote section only when at least one footnote is referenced
        if (footnotes && footnoteOrder.size > 0) {
          tokens.push({
            type: 'footnoteSection',
            raw: '',
            definitions: footnoteDefinitions,
            order: footnoteOrder,
            backrefs: footnoteBackrefs,
          } as unknown as Token);
        }

        return tokens;
      },
    },
    renderer: {
      heading(token: Tokens.Heading) {
        if (!headingAnchors) {
          return false;
        }
        const h = token as CustomHeading;
        const slug = h.anchor!;
        const content = this.parser.parseInline(h.tokens);
        const label = escapeHtml(h.displayText!);
        const anchor = `<a href="#${slug}" aria-label="Link to heading '${label}'" data-heading-content="${label}" class="anchor"></a>`;
        return `<h${h.depth} id="${slug}">${content}${anchor}</h${h.depth}>\n`;
      },

      codespan(token: Tokens.Codespan) {
        if (!colorChips) {
          return false;
        }
        const rendered = renderColorCode(token.text);
        if (rendered !== false) {
          return rendered;
        }
        return false;
      },

      list(token: Tokens.List) {
        if (!taskLists || !token.items.some((i) => i.task)) {
          return false;
        }
        let body = '';
        for (const item of token.items) {
          body += this.listitem(item);
        }
        const tag = token.ordered ? 'ol' : 'ul';
        const startAttr = token.ordered && token.start !== 1 ? ` start="${token.start}"` : '';
        return `<${tag}${startAttr} class="task-list">\n${body}</${tag}>\n`;
      },

      checkbox({ checked }: Tokens.Checkbox) {
        if (!taskLists) {
          return false;
        }
        return `<input type="checkbox" disabled class="task-list-item-checkbox"${checked ? ' checked' : ''}> `;
      },

      listitem(item: Tokens.ListItem) {
        if (!taskLists) {
          return false;
        }
        if ((item as CustomListItem).inapplicable) {
          const checkbox = '<input type="checkbox" disabled class="task-list-item-checkbox" data-inapplicable="true"> ';
          const first = item.tokens[0];
          const inlineHtml = this.parser.parseInline((first as Tokens.Paragraph | Tokens.Text).tokens!);
          const rest = this.parser.parse(item.tokens.slice(1));
          const label = inlineHtml ? `<s>${inlineHtml}</s>` : '';
          if (first.type === 'paragraph') {
            return `<li class="task-list-item"><p>${checkbox}${label}</p>\n${rest}</li>\n`;
          }
          return `<li class="task-list-item">${checkbox}${label}${rest}</li>\n`;
        }
        if (item.task) {
          return `<li class="task-list-item">${this.parser.parse(item.tokens)}</li>\n`;
        }
        return false;
      },

      tablecell(cell: Tokens.TableCell) {
        if (!taskTables) {
          return false;
        }
        if ((cell as CustomTableCell).taskTableItem) {
          const align = cell.align ? ` align="${cell.align}"` : '';
          return `<td${align} class="task-table-item">${this.parser.parseInline(cell.tokens)}</td>\n`;
        }
        return false;
      },

      code(token: Tokens.Code) {
        const info = token.lang?.trim() ?? '';
        const lang = info.split(/\s+/)[0];

        // Diagram blocks (mermaid, plantuml/puml, geojson, topojson, stl, kroki & Kroki diagram languages)
        if (diagrams && lang) {
          if (PASSTHROUGH_DIAGRAM_TYPES.has(lang)) {
            const cls = lang === 'puml' ? 'plantuml' : lang;
            return `<pre class="${cls}"><code>${escapeHtml(token.text)}</code></pre>\n`;
          }
          if (lang === 'kroki') {
            return `<pre class="kroki"><code>${escapeHtml(token.text)}</code></pre>\n`;
          }
          if (KROKI_DIAGRAM_TYPES.has(lang)) {
            return `<pre class="kroki" data-diagram-type="${lang}"><code>${escapeHtml(token.text)}</code></pre>\n`;
          }
        }

        // Merge request suggestion blocks
        if (suggestions && lang) {
          const sugMatch = lang.match(/^suggestion(?::(-?\d+)\+(\d+))?$/);
          if (sugMatch) {
            const rangeAttrs = sugMatch[1]
              ? ` data-from-offset="${sugMatch[1]}" data-to-offset="${sugMatch[2]}"`
              : '';
            return `<div class="gl-suggestion" data-suggestion${rangeAttrs}><pre class="suggestion"><code>${escapeHtml(token.text)}</code></pre></div>\n`;
          }
        }

        // Math blocks
        if (math && lang === 'math') {
          return `<div class="gl-math-block" data-math-style="display">${escapeHtml(token.text)}</div>\n`;
        }

        // GLQL blocks
        if (glql && lang === 'glql') {
          return `<div class="glql-wrapper" data-glql><pre class="glql"><code>${escapeHtml(token.text)}</code></pre></div>\n`;
        }

        // JSON tables
        if (jsonTables && lang === 'json:table') {
          try {
            const data = JSON.parse(token.text) as JsonTableData;
            const caption = data.caption ?? 'Generated with JSON data';
            const items: Record<string, unknown>[] = Array.isArray(data.items) ? data.items : [];
            let fields: JsonTableField[] = [];

            if (Array.isArray(data.fields)) {
              fields = data.fields.map((f) => {
                if (typeof f === 'string') {
                  return { key: f, label: f };
                }
                return { key: f.key, label: f.label ?? f.key, sortable: !!f.sortable };
              });
            } else if (items.length > 0) {
              fields = Object.keys(items[0]).map((key) => ({ key, label: key }));
            }

            const isMarkdown = !!data.markdown;
            const captionHtml = isMarkdown
              ? this.parser.parseInline(Lexer.lexInline(caption, this.options))
              : escapeHtml(caption);

            let tableHtml = '<table class="gl-table gl-json-table">\n';
            tableHtml += `<caption>${captionHtml}</caption>\n`;
            tableHtml += '<thead>\n<tr>\n';
            for (const f of fields) {
              tableHtml += `<th>${escapeHtml(f.label)}${f.sortable ? ' <span class="sortable">↕</span>' : ''}</th>\n`;
            }
            tableHtml += '</tr>\n</thead>\n';
            tableHtml += '<tbody>\n';

            for (const row of items) {
              tableHtml += '<tr>\n';
              for (const f of fields) {
                const val = row[f.key] !== undefined ? String(row[f.key]) : '';
                const cellContent = isMarkdown
                  ? this.parser.parseInline(Lexer.lexInline(val, this.options))
                  : escapeHtml(val);
                tableHtml += `<td>${cellContent}</td>\n`;
              }
              tableHtml += '</tr>\n';
            }

            tableHtml += '</tbody>\n</table>\n';
            return tableHtml;
          } catch {
            return `<div class="gl-json-table-error"><p>Invalid JSON table</p><pre><code>${escapeHtml(token.text)}</code></pre></div>\n`;
          }
        }

        return false;
      },
    },
  };
}
