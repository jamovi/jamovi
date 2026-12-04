
export type AddonId = { ns: string, name: string };

// an addon in an analysis whose module isn't installed. with settings, its
// options are in the analysis (and can be discarded); without, it's known only
// from its results, saved with the file (an addon without options)
export type MissingAddon = AddonId & { settings: boolean };

// an addon's options are carried in its parent's options, named
// addons/<ns>/<name>/<option>. the server (addon_prefix() in
// server/jamovi/server/options.py) and jmvcore (Options$.addonPrefix()) build
// the same prefix, and all three must agree
export const addonPrefix = (ns: string, name: string) => `addons/${ ns }/${ name }/`;

// the addon an option belongs to, from its name, or null for an analysis' own
export const addonIdOf = (optionName: string): AddonId | null => {
    if ( ! optionName.startsWith('addons/'))
        return null;
    const parts = optionName.split('/');
    if (parts.length < 4)
        return null;
    return { ns: parts[1], name: parts[2] };
};

// identifies a set of addons, so two sets can be compared
export const addonsKey = (addons: AddonId[]) => addons.map(addon => `${ addon.ns }::${ addon.name }`).join(',');

// the addons (by ns and name) which added or changed elements of results (as
// protobuf), in the order they're found
export const addonsInResults = (element: any): AddonId[] => {
    const found = new Map<string, AddonId>();
    const note = (addon: any) => {
        if (addon && addon.ns && addon.name)
            found.set(`${ addon.ns }::${ addon.name }`, { ns: addon.ns, name: addon.name });
    };
    const walk = (element: any) => {
        if ( ! element)
            return;
        note(element.addon);
        for (let change of element.modifiedBy ?? [ ])
            note(change);
        for (let child of element.group?.elements ?? [ ])
            walk(child);
        for (let child of element.array?.elements ?? [ ])
            walk(child);
    };
    walk(element);
    return [ ...found.values() ];
};
