import { describe, expect, it } from 'vitest';

import { addonsInResults } from '../addons';

describe('addonsInResults', () => {
    it('finds the addons which added or changed elements, through groups and arrays, once each', () => {
        const results = {
            name: '',
            addon: null,
            modifiedBy: [ ],
            group: {
                elements: [
                    { name: 'main', table: { }, modifiedBy: [ ] },
                    {
                        name: 'assump',
                        group: {
                            elements: [
                                { name: 'homo2', addon: { ns: 'moretests', name: 'anova' }, table: { } },
                                { name: 'norm', modifiedBy: [ { ns: 'moretests', name: 'anova', columns: [ 't[ks]' ] } ], table: { } },
                            ],
                        },
                    },
                    {
                        name: 'plots',
                        array: {
                            elements: [
                                { name: '1', modifiedBy: [ { ns: 'other', name: 'plots' } ], image: { } },
                            ],
                        },
                    },
                ],
            },
        };

        expect(addonsInResults(results)).toEqual([
            { ns: 'moretests', name: 'anova' },
            { ns: 'other', name: 'plots' },
        ]);
    });

    it('finds none in results without addons, or without results', () => {
        expect(addonsInResults({ group: { elements: [ { name: 'main', table: { } } ] } })).toEqual([ ]);
        expect(addonsInResults(undefined)).toEqual([ ]);
        expect(addonsInResults(null)).toEqual([ ]);
    });

    it('ignores an empty addon (as protobuf may give one)', () => {
        expect(addonsInResults({ addon: { ns: '', name: '' }, group: { elements: [ ] } })).toEqual([ ]);
    });
});
