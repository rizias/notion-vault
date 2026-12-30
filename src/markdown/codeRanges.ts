import MarkdownIt from 'markdown-it';

const fenceParser = new MarkdownIt({ html: false });

export const collectCodeLineRanges = (markdown: string): { start: number; end: number }[] => {
  const tokens = fenceParser.parse(markdown, {});
  const ranges: { start: number; end: number }[] = [];
  for (const tok of tokens) {
    if ((tok.type === 'fence' || tok.type === 'code_block') && tok.map) {
      ranges.push({ start: tok.map[0], end: tok.map[1] });
    }
  }
  return ranges;
};
