'use strict';

import fs from 'fs';
import path from 'path';
import util from 'util';
import child_process from 'child_process';
import temp from 'temp';

// 'https://...', 'ssh://...', 'git://...' or scp-style 'git@host:owner/repo'
const isUrl = function(source) {
    if (typeof source !== 'string')
        return false;
    return /^(https?|ssh|git):\/\//.test(source)
        || /^[\w.-]+@[\w.-]+:/.test(source);
};

// a github page url like https://github.com/owner/repo/tree/<ref>/<subdir>
// (what you get copying the address bar) becomes the repo url, plus the ref
// and subdir. a ref containing '/' can't be told apart from the subdir, so
// that takes --ref and --subdir instead
const parse = function(url) {
    let match = /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?(?:\/tree\/([^/]+)(?:\/(.+?))?)?\/?$/.exec(url);
    if (match === null)
        return { url, ref: undefined, subdir: undefined };
    let [ , owner, repo, ref, subdir ] = match;
    return { url: `https://github.com/${ owner }/${ repo }.git`, ref, subdir };
};

// git's stderr is held back, and only passed on if the error is reported
const git = function(args) {
    try {
        return child_process.execFileSync('git', args, {
            encoding: 'utf-8',
            stdio: [ 'ignore', 'pipe', 'pipe' ],
            // fail, rather than wait for credentials, on a private or mistyped repo
            env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0' }),
        });
    }
    catch (e) {
        if (e.code === 'ENOENT')
            throw 'git is required to build a module from a url, but it could not be found';
        throw (e.stderr || e.message).trim();
    }
};

// clones the module into a temp dir (removed when jmc exits), and returns the
// path to its source. ref is a branch, tag or commit (default: the default
// branch), and subdir is where the module sits within the repo
const fetch = function(source, options) {

    let { url, ref, subdir } = parse(source);
    if (options.ref)
        ref = options.ref;
    if (options.subdir)
        subdir = options.subdir;

    console.log(util.format('fetching %s%s\n', url, ref ? ` @ ${ ref }` : ''));

    let dir = temp.mkdirSync('jmc-src');
    git([ 'init', '--quiet', dir ]);
    git([ '-C', dir, 'remote', 'add', 'origin', url ]);

    try {
        // a branch, a tag, or a full commit sha the server lets us ask for
        // (github does) can be fetched on its own
        git([ '-C', dir, 'fetch', '--depth', '1', 'origin', ref || 'HEAD' ]);
        git([ '-C', dir, 'checkout', '--quiet', '--detach', 'FETCH_HEAD' ]);
    }
    catch (e) {
        // an abbreviated sha can't, so fall back to fetching everything
        if (ref === undefined)
            throw util.format("unable to fetch '%s'\n\n%s", url, e);
        try {
            git([ '-C', dir, 'fetch', '--tags', 'origin' ]);
        }
        catch (e) {
            throw util.format("unable to fetch '%s'\n\n%s", url, e);
        }
        try {
            git([ '-C', dir, 'checkout', '--quiet', '--detach', ref ]);
        }
        catch (e) {
            throw util.format("'%s' has no branch, tag or commit '%s'", url, ref);
        }
    }

    let commit = git([ '-C', dir, 'rev-parse', 'HEAD' ]).trim();
    console.log(util.format('at commit %s\n', commit));

    let srcDir = dir;
    if (subdir) {
        srcDir = path.resolve(dir, subdir);
        let rel = path.relative(dir, srcDir);
        if (rel.startsWith('..') || path.isAbsolute(rel))
            throw util.format("--subdir '%s' must be inside the repository", subdir);
        if ( ! fs.existsSync(srcDir))
            throw util.format("'%s' has no directory '%s'", url, subdir);
    }

    if ( ! fs.existsSync(path.join(srcDir, 'jamovi'))) {
        if (subdir)
            throw util.format("'%s' in '%s' isn't a jamovi module (it has no jamovi/ directory)", subdir, url);
        else
            throw util.format("'%s' isn't a jamovi module (it has no jamovi/ directory) -- if the module is in a subdirectory, use --subdir", url);
    }

    return srcDir;
};

export default { isUrl, fetch };
