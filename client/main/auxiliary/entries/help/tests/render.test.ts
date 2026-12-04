// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';
import { renderDoc } from '../render';

describe('help document rendering', () => {
    it('keeps the document structure', () => {
        const doc = renderDoc([
            '# Independent Samples T-Test',
            '',
            '## Options',
            '',
            '### Tests',
            '',
            '- **Welch\'s** — does not assume equal variances, see `len`.',
            '',
            '| Check | Tests |',
            '|---|---|',
            '| Levene | variances |',
        ].join('\n'));

        expect(doc.querySelector('h1')?.textContent).toBe('Independent Samples T-Test');
        expect(doc.querySelector('h2')?.textContent).toBe('Options');
        expect(doc.querySelector('h3')?.textContent).toBe('Tests');
        expect(doc.querySelector('li strong')?.textContent).toBe('Welch\'s');
        expect(doc.querySelector('li code')?.textContent).toBe('len');
        expect(doc.querySelectorAll('table td')).toHaveLength(2);
        // its direction comes from its own text, not the UI's
        expect(doc.getAttribute('dir')).toBe('auto');
    });

    it('typesets display and inline maths without markdown mangling the TeX', () => {
        const doc = renderDoc([
            '- **Effect size** — Cohen\'s d, where $\\mu_0$ is the test value:',
            '',
            '  $$\\begin{aligned}',
            '  d &= \\frac{M_1 - M_2}{s_p} \\\\[4pt]',
            '  s_p^2 &= \\frac{(n_1 - 1)s_1^2}{n_1 - 2}',
            '  \\end{aligned}$$',
        ].join('\n'));

        const display = doc.querySelectorAll('.aux-help-math-display .katex-display');
        const inline = doc.querySelectorAll('.aux-help-math:not(.aux-help-math-display) .katex');
        expect(display).toHaveLength(1);
        expect(inline).toHaveLength(1);
        // katex reports TeX it can't parse in a .katex-error, rather than throwing
        expect(doc.querySelector('.katex-error')).toBeNull();
        // underscores in the TeX haven't become emphasis
        expect(doc.querySelector('em')).toBeNull();
        expect(doc.textContent).not.toContain('');
    });

    it('leaves the $ in code alone', () => {
        const doc = renderDoc([
            'The table is `results$main$asDF`, or in a block:',
            '',
            '```r',
            'res <- jmv::ttestIS(data, vars = len, group = supp)',
            'res$ttest$asDF$stat',
            '```',
            '',
            '~~~',
            'x$a$b',
            '~~~',
            '',
            'And ``a$b`c$d`` with backticks inside.',
        ].join('\n'));

        expect(doc.querySelector('.katex')).toBeNull();
        const code = Array.from(doc.querySelectorAll('code')).map((el) => el.textContent);
        expect(code[0]).toBe('results$main$asDF');
        expect(code[1]).toContain('res$ttest$asDF$stat');
        expect(code[2]).toContain('x$a$b');
        expect(code[3]).toBe('a$b`c$d');
    });

    it('leaves prices, and $ escaped or with spaces inside, as text', () => {
        const doc = renderDoc('It costs $5 and $10. Not maths: \\$x\\$, $ x$, $x $.');

        expect(doc.querySelector('.katex')).toBeNull();
        expect(doc.textContent).toContain('$5 and $10');
    });

    it('typesets maths beside code, and maths of one character', () => {
        const doc = renderDoc('Where $x$ is `data$x`, and $$\\bar{x}$$ its mean, $\\alpha = .05$.');

        expect(doc.querySelectorAll('.aux-help-math:not(.aux-help-math-display) .katex')).toHaveLength(2);
        expect(doc.querySelectorAll('.aux-help-math-display')).toHaveLength(1);
        expect(doc.querySelector('code')?.textContent).toBe('data$x');
    });

    it('strips markup the documents shouldn\'t carry', () => {
        const doc = renderDoc('Text <img src=x onerror="alert(1)"> <script>alert(2)</script> [link](javascript:alert(3))');

        expect(doc.querySelector('img, script')).toBeNull();
        expect(doc.querySelector('a')?.getAttribute('href') ?? '').not.toContain('javascript');
    });

    it('keeps relative links to other documents', () => {
        const doc = renderDoc('See [checking assumptions](topics/assumption-checks.md).');

        expect(doc.querySelector('a')?.getAttribute('href')).toBe('topics/assumption-checks.md');
    });
});
