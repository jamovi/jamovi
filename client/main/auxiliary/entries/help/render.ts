import katex from 'katex';
import { h, richMarkdown, type RichOptions } from '../../../../common/htmlelementcreator';

// renders a module's markdown help document, sanitized to the tags below,
// with its TeX ($$display$$ and $inline$) typeset by katex

const docOptions: RichOptions = {
    tags: [
        'h1', 'h2', 'h3', 'h4', 'p', 'ul', 'ol', 'li', 'blockquote', 'hr', 'br',
        'strong', 'b', 'em', 'i', 's', 'del', 'sub', 'sup', 'code', 'pre', 'a',
        'table', 'thead', 'tbody', 'tr', 'th', 'td',
    ],
    attributes: {
        a: ['href', 'title'],
    },
};

// the maths is taken out of the markdown before it's parsed (so markdown
// doesn't mangle the TeX), leaving a marker in its place that's swapped for
// the typeset maths afterwards. the markers are private use characters,
// which markdown and the sanitizer leave alone
const MATH_START = '';
const MATH_END = '';
const MATH_MARKER = /(\d+)/g;

type MathItem = {
    tex: string;
    // as it was in the document, $s included
    source: string;
    display: boolean;
};

// code (fenced blocks, and inline code spans) is set aside while the maths is
// found, as R code uses $ throughout (results$main$asDF), behind markers of
// its own, and put back as it was before the markdown is parsed. what's code
// by its indentation depends on what's around it, so is left to the markdown
// parser: maths found there is put back by typesetMaths()
const CODE_START = '';
const CODE_END = '';
const CODE_MARKER = /(\d+)/g;
// a fence of three or more ` or ~, to one at least as long closing it (or the end)
const FENCED_CODE = /^ {0,3}(`{3,}|~{3,})[\s\S]*?(?:^ {0,3}\1[`~]*[ \t]*$|(?![\s\S]))/gm;
// a run of backticks, to the next run of the same length
const INLINE_CODE = /(?<!`)(`+)(?!`)[\s\S]*?[^`]\1(?!`)/g;
// $$display$$, and $inline$ as pandoc has it: no space just inside either $,
// and no digit straight after the closing one, so prices ($5 and $10) aren't
// maths. a $ escaped with \ isn't either, and neither contains code
// (\uE002 is CODE_START)
const DISPLAY_MATH = /(?<!\\)\$\$([^\uE002]+?)\$\$/g;
const INLINE_MATH = /(?<![\\$])\$(?![\s$])([^$\n\uE002]*?[^\s$\\\uE002])\$(?!\d)/g;

function extractMaths(source: string): { source: string, maths: MathItem[] } {
    const code: string[] = [];
    const setAside = (text: string) => {
        code.push(text);
        return `${ CODE_START }${ code.length - 1 }${ CODE_END }`;
    };
    const maths: MathItem[] = [];
    const marker = (source: string, tex: string, display: boolean) => {
        maths.push({ tex: tex.trim(), source, display });
        return `${ MATH_START }${ maths.length - 1 }${ MATH_END }`;
    };
    source = source
        .replace(FENCED_CODE, setAside)
        .replace(INLINE_CODE, setAside)
        .replace(DISPLAY_MATH, (match, tex: string) => marker(match, tex, true))
        .replace(INLINE_MATH, (match, tex: string) => marker(match, tex, false))
        .replace(CODE_MARKER, (_, i: string) => code[Number(i)]);
    return { source, maths };
}

function typesetMaths(root: HTMLElement, maths: MathItem[]): void {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const textNodes: Text[] = [];
    while (walker.nextNode()) {
        const node = walker.currentNode as Text;
        if (node.data.includes(MATH_START))
            textNodes.push(node);
    }

    for (const node of textNodes) {
        const inCode = node.parentElement?.closest('code, pre') != null;
        const fragment = document.createDocumentFragment();
        let last = 0;
        for (const match of node.data.matchAll(MATH_MARKER)) {
            const index = match.index ?? 0;
            if (index > last)
                fragment.append(node.data.slice(last, index));
            const item = maths[Number(match[1])];
            if (item !== undefined && inCode) {
                fragment.append(item.source);
            }
            else if (item !== undefined) {
                // maths reads left to right, even in a right-to-left document
                const element = h('span', { class: item.display ? 'aux-help-math aux-help-math-display' : 'aux-help-math', dir: 'ltr' });
                // katex escapes the TeX it's given, and with trust off (the
                // default) won't produce links or other active content
                katex.render(item.tex, element, { displayMode: item.display, throwOnError: false });
                fragment.append(element);
            }
            last = index + match[0].length;
        }
        if (last < node.data.length)
            fragment.append(node.data.slice(last));
        node.replaceWith(fragment);
    }
}

export function renderDoc(source: string): HTMLElement {
    const { source: markdown, maths } = extractMaths(source);
    // dir=auto: a document is in English unless its module ships a
    // translation, so its direction can differ from the UI's
    const article = h('article', { class: 'aux-help-doc', dir: 'auto' }, ...richMarkdown(markdown, docOptions));
    typesetMaths(article, maths);
    return article;
}
