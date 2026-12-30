import { parser } from '@lezer-grammars/mermaid';
import { highlightTree, tagHighlighter, tags } from '@lezer/highlight';

const mermaidHighlighter = tagHighlighter([
  { tag: tags.comment, class: 'hljs-comment' },
  { tag: tags.keyword, class: 'hljs-keyword' },
  { tag: tags.controlKeyword, class: 'hljs-keyword' },
  { tag: tags.definitionKeyword, class: 'hljs-keyword' },
  { tag: tags.operatorKeyword, class: 'hljs-keyword' },
  { tag: tags.string, class: 'hljs-string' },
  { tag: tags.number, class: 'hljs-number' },
  { tag: tags.bool, class: 'hljs-literal' },
  { tag: tags.operator, class: 'hljs-operator' },
  { tag: tags.variableName, class: 'hljs-variable' },
  { tag: tags.propertyName, class: 'hljs-attr' },
  { tag: tags.typeName, class: 'hljs-type' },
  { tag: tags.className, class: 'hljs-type' },
  { tag: tags.labelName, class: 'hljs-title' },
  { tag: tags.meta, class: 'hljs-meta' },
  { tag: tags.punctuation, class: 'hljs-punctuation' },
  { tag: tags.bracket, class: 'hljs-punctuation' },
]);

export const highlightMermaidCode = (code: string, escapeHtml: (raw: string) => string): string => {
  if (code === '') return '';
  try {
    const tree = parser.parse(code);
    const parts: string[] = [];
    let cursor = 0;
    highlightTree(tree, mermaidHighlighter, (from, to, classes) => {
      if (from > cursor) parts.push(escapeHtml(code.slice(cursor, from)));
      parts.push(`<span class="${classes}">${escapeHtml(code.slice(from, to))}</span>`);
      cursor = to;
    });
    if (cursor < code.length) parts.push(escapeHtml(code.slice(cursor)));
    return parts.join('');
  } catch {
    return '';
  }
};
