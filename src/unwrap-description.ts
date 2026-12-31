import { fromMarkdown } from 'mdast-util-from-markdown';

type Node = ReturnType<typeof fromMarkdown> | ReturnType<typeof fromMarkdown>['children'][number];

/**
 * A description without the line breaks its author wrapped it with. It is read
 * as Markdown, and only the lines of one paragraph are joined: blank lines,
 * list items, code blocks, headings, hard breaks and tables stay.
 */
export function unwrapDescription(text: string): string {
  const paragraphs: { start: number; end: number; quoted: boolean }[] = [];
  const find = (node: Node, quoted: boolean): void => {
    if (node.type === 'paragraph') {
      paragraphs.push({ start: node.position!.start.offset!, end: node.position!.end.offset!, quoted });
    } else if ('children' in node) {
      for (const child of node.children) find(child as Node, quoted || node.type === 'blockquote');
    }
  };
  find(fromMarkdown(text), false);

  // From the last, so that the earlier offsets still hold.
  return paragraphs.reduceRight((result, { start, end, quoted }) => result.slice(0, start) + joinLines(result.slice(start, end), quoted) + result.slice(end), text);
}

/** A table row, or an item of a list that CommonMark reads as part of the paragraph. */
const OWN_LINE = /^[ \t]*(?:\||•|\d{1,9}[.)][ \t])/;
const DELIMITER_ROW = /^[ \t>]*:?-+:?[ \t]*\|/;

function joinLines(paragraph: string, quoted: boolean): string {
  const lines = paragraph.split(/\r\n|\r|\n/);
  // CommonMark has no tables, so one reads as a paragraph. One written without
  // outer pipes is known only by the row under its heading.
  if (lines.some((line) => DELIMITER_ROW.test(line))) return paragraph;
  let previous = '';
  return lines.reduce((joined, line) => {
    const next = quoted ? line.replace(/^[ \t]*(?:>[ \t]?)*/, '') : line;
    const kept = /(?: {2}|\\)$/.test(previous) || previous.trimStart().startsWith('|') || OWN_LINE.test(next);
    previous = next;
    // A kept line keeps its quotation marker.
    return kept ? `${joined}\n${line}` : `${joined.trimEnd()} ${next.trimStart()}`;
  }, (previous = lines.shift()!));
}
