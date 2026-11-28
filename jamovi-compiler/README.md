
# jamovi-compiler

## installation

The jamovi-compiler requires that you have [nodejs](https://nodejs.org/en/) installed.

The jamovi-compiler can then be installed with the npm command:

    sudo npm install -g git+https://git@github.com/jamovi/jamovi-compiler.git

## use

Once installed, the jamovi-compiler can simply be invoked

    jmc

or if the target R package isn't the current directory

    jmc /path/to/package

### from a url

`--install` and `--build` also take a git url, in which case the module is cloned into a temporary directory (removed afterwards) and built from there:

    jmc --install https://github.com/owner/repo
    jmc --install https://github.com/owner/repo --ref 1a2b3c4 --subdir mymodule

`--ref` is a branch, tag or commit (the default branch otherwise), and `--subdir` is where the module sits within the repository. A github page url such as `https://github.com/owner/repo/tree/<ref>/<subdir>` works too. Because the clone is thrown away, the module's dependencies are compiled afresh each time.

## what it does

The jamovi-compiler looks for `.a.yaml` and `.r.yaml` files in your package's `inst/jamovi` folder. From these it generates header, body and UI files. For example, a package with the following files:

 - inst/jamovi/supertest.a.yaml
 - inst/jamovi/supertest.r.yaml

would result in:

 - R/supertest.h.R *
 - R/supertest.b.R
 - ui/supertest.options.js *
 - ui/supertest.src.js
 - inst/jamovi/supertest.js *

`.h.R`, `.options.js` and `.js` files are overwritten by the compiler each time (marked with a \*), and should not be edited. `.b.R` and `.src.js` files are only created if they don't already exist, and are intended to be edited.
