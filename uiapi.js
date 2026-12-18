
// the api jamovi provides to a module's ui code. a module imports it as
//
//     import { FormatDef } from 'jamovi';
//
// and it's injected where ui code uses it as free variables (as older ui
// code does). jamovi (29+) provides it as globalThis.jamovi, before
// importing the ui

const api = globalThis.jamovi;
if (api === undefined)
    throw new Error('the jamovi ui api is not available');

export const ui = api.ui;
export const View = api.View;
export const DefaultControls = api.DefaultControls;
export const FormatDef = api.FormatDef;
export const Format = api.Format;
export const utils = api.utils;
