
# the functions available to data-bindings, i.e. (a && b), (length(vars) > 0),
# in addition to levels(), which comes from the options. these are kept to
# simple functions of the options' values
bindingFunctions <- function() {
    names <- c(
        '(', '!', '&&', '||', '&', '|',
        '==', '!=', '<', '<=', '>', '>=', '%in%', '*',
        '[', '[[', 'c', 'length', 'is.null',
        'min', 'unique', 'as.numeric', 'strsplit')
    list2env(mget(names, envir=baseenv()), parent=emptyenv())
}

#' The jmv Options classes
#' @export
Options <- R6::R6Class(
    "Options",
    private=list(
        .analysis=NA,
        .package=NA,
        .name=NA,
        .options=NA,
        .pb=NA,
        .env=NA,
        .ppi=72,
        .theme='default',
        .palette='jmv',
        .decSymbol='.',
        .lang='',
        .skippedAddons=list(),
        .requiresData=TRUE,
        .translator=NA,
        .parentOptions=NULL),
    active=list(
        analysis=function(analysis) {
            if (missing(analysis))
                return(private$.analysis)
            private$.analysis <- analysis
        },
        requiresData=function() {
            private$.requiresData
        },
        varsRequired=function() {
            vars <- list()
            for (option in private$.options)
                vars <- c(vars, option$vars)
            vars <- unique(vars)
            vars
        },
        gtg=function() {
            for (option in private$.options)
                if ( ! option$gtg)
                    return(FALSE)
            TRUE
        },
        names=function() names(private$.options),
        ppi=function() private$.ppi,
        theme=function() private$.theme,
        palette=function() private$.palette,
        decSymbol=function() private$.decSymbol,
        # the addons the server didn't send, as they don't support this
        # version of the analysis (its interfaceVersion). each is a list of
        # ns, name, title, module, version and versions
        .addonsSkipped=function() private$.skippedAddons,
        options=function() private$.options),
    public=list(
        initialize=function(package='jmv', name='', requiresData=TRUE, ...) {

            private$.package <- package
            private$.name <- name
            private$.requiresData <- requiresData

            private$.analysis <- NULL
            private$.options <- list()
            private$.env <- new.env(parent=bindingFunctions())
            private$.pb <- NULL
            private$.translator <- NULL

            args <- list(...)
            if ('.ppi' %in% names(args))
                private$.ppi <- args$ppi
            if ('theme' %in% names(args))
                private$.theme <- args$theme
            if ('palette' %in% names(args))
                private$.palette <- args$palette
            if ('decSymbol' %in% names(args))
                private$.decSymbol <- args$decSymbol

            private$.env[["levels"]] <- self$levels
        },
        .addOption=function(option) {
            option$.setParent(self)
            private$.options[[option$name]] <- option
            private$.env[[option$name]] <- option$value
        },
        .getData=function() {
            if (is.null(private$.analysis))
                return(NULL)
            private$.analysis$data
        },
        check=function(checkValues=FALSE, checkVars=FALSE, checkData=FALSE) {
            for (option in private$.options)
                option$check(checkValues, checkVars, checkData)
        },
        values=function() {
            private$.env
        },
        translate=function(text, n=1) {

            if (is.null(private$.translator)) {
                if (private$.lang == '') {
                    code <- Sys.getenv('LANGUAGE')
                    if (code == '') {
                        locale <- Sys.getlocale('LC_MESSAGES')
                        code <- strsplit(locale, '.', fixed=TRUE)[[1]][1]
                        if (is.null(code) || is.na(code))
                            code <- 'en'
                    }
                    private$.lang <- code
                }
                private$.translator <- createTranslator(private$.package, private$.lang)
            }

            private$.translator$translate(text, n)
        },
        eval=function(value, ..., .isText=TRUE) {

            # titles, descriptions, etc. are evaluated too, and can be text in
            # brackets, i.e. (18-25), or (!). so where a value could be text, it's
            # only a data-binding if it begins with a name. where it couldn't be,
            # i.e. visible, anything in brackets is, i.e. (!a), or ((a || b) && c)

            if (inherits(value, 'character')) {

                if (is.null(value))
                    return(NULL)
                if (value == 'TRUE')
                    return(TRUE)
                if (value == 'FALSE')
                    return(FALSE)
                if (value == '')
                    return('')

                vars <- list(...)
                for (name in names(vars))
                    private$.env[[name]] <- vars[[name]]

                if (.isText)
                    match <- regexpr('^\\([\\$A-Za-z].*\\)$', value)
                else
                    match <- regexpr('^\\(.*\\)$', value)

                if (match != -1) {  # data-binding

                    content <- substring(value, match + 1, attr(match, 'match.length') - 1)

                    match <- regexpr('^levels\\([\\$A-Za-z].*\\)$', content)

                    if (match != -1) {  # levels

                        optionName <- substring(content, 8, nchar(content)-1)

                        if (optionName == '$key') {
                            optionValue <- vars$.key
                        } else if (self[['has']](optionName)) {
                            optionValue <- self[['get']](optionName)
                        } else {
                            reject("Option '{}' does not exist, cannot be bound to", optionName, code=NULL)
                        }

                        if (is.null(optionValue))
                            return(character())

                        data <- self[['.getData']]()

                        if (optionValue %in% colnames(data)) {
                            return(levels(data[[optionValue]]))
                        } else {
                            reject("Variable '{}' does not exist in the data", optionValue, code=NULL)
                        }
                    }
                    else if (content == '$key') {

                        return(vars$.key)

                    } else if (self[['has']](content)) {

                        return(self[['get']](content))

                    } else if (grepl('[A-Za-z][A-Za-z0-9_]*:[A-Za-z][A-Za-z0-9_]*', content)) {

                        subed <- regexSub(
                            '[A-Za-z][A-Za-z0-9_]*:[A-Za-z][A-Za-z0-9_]*',
                            content,
                            function(x) {
                                split <- strsplit(x, ':')[[1]]
                                name  <- split[1]
                                value <- split[2]
                                return (self[['has']](name) && (value %in% self[['get']](name)))
                            })

                        return(self[['.eval']](subed))

                    } else {

                        value <- try({ self[['.eval']](content) })
                        if (inherits(value, 'try-error')) {
                            message <- jmvcore::format("Could not resolve '{}'", content)
                            stop(message, call.=FALSE)
                        }
                        return(value)
                    }

                } else if (grepl('^`.*`$', value)) {

                    value <- self$translate(value)
                    value <- substring(value, 2, nchar(value)-1)
                    formatStr <- function(...) format(str=value, ...)
                    value <- do.call(formatStr, as.list(private$.env))

                } else {

                    nch <- nchar(value)
                    if ( ! is.na(suppressWarnings(as.numeric(value)))) {
                        value <- as.numeric(value)
                    } else {
                        value <- self$translate(value)
                        value <- jmvcore::format(value, ...)
                    }
                }

                if (length(names(vars)) > 0)
                    rm(list=names(vars), envir=private$.env)
            }

            value
        },
        .eval=function(text) {

            transformed <- gsub('\\$', '.', text)
            value <- try(eval(parse(text=transformed, keep.source=FALSE), envir=private$.env), silent=TRUE)

            if (inherits(value, "try-error")) {
                reason <- extractErrorMessage(value)
                stop(format("Could not evaluate '{text}'\n    {reason}", text=text, reason=reason), call.=FALSE)
            }

            value
        },
        option=function(name) {
            private$.options[[name]]
        },
        get=function(name) {
            private$.options[[name]]$value
        },
        has=function(name) {
            name %in% names(private$.options)
        },
        .setParentOptions=function(parentOptions) {
            # called when the analysis becomes an addon, see Analysis$addAddon()
            private$.parentOptions <- parentOptions
        },
        .addonId=function() {
            # the addon these options are of, as a list of ns and name, or
            # NULL for an analysis' own
            if (is.null(private$.parentOptions))
                return(NULL)
            list(ns=private$.package, name=private$.name)
        },
        .addonPrefix=function() {
            # the server (addon_prefix() in server/jamovi/server/options.py)
            # and the client (addonPrefix() in client/common/addons.ts) build
            # the same prefix, and all three must agree
            paste0('addons/', private$.package, '/', private$.name, '/')
        },
        .rootNames=function(names) {
            # an addon's options are carried in its parent's options, named
            # addons/<ns>/<name>/<option>. this maps option names, as an addon
            # knows them (and parent:<name> for its parent's), to the names
            # they're carried as. an analysis which isn't an addon maps them
            # to themselves
            if (is.null(private$.parentOptions) || identical(names, '*'))
                return(names)
            prefix <- self$.addonPrefix()
            vapply(names, function(name) {
                if (startsWith(name, 'parent:'))
                    substring(name, nchar('parent:') + 1)
                else
                    paste0(prefix, name)
            }, '', USE.NAMES=FALSE)
        },
        .relevantChanges=function(rootNames) {
            # the changes (named as options are carried, see .rootNames())
            # these options' results might depend on: an analysis' results
            # don't depend on its addons' options, and an addon's results
            # depend on its own and its parent's, but not other addons'
            isAddons <- startsWith(rootNames, 'addons/')
            if (is.null(private$.parentOptions))
                return(rootNames[ ! isAddons])
            rootNames[ ! isAddons | startsWith(rootNames, self$.addonPrefix())]
        },
        .rootOption=function(rootName) {
            # the option carried as rootName, see .rootNames()
            if (is.null(private$.parentOptions))
                return(private$.options[[rootName]])
            prefix <- self$.addonPrefix()
            if (startsWith(rootName, prefix))
                return(private$.options[[substring(rootName, nchar(prefix) + 1)]])
            private$.parentOptions$option(rootName)
        },
        .rootProtoBuf=function() {
            # the options, named as they're carried, see .rootNames()
            pb <- private$.pb
            if (is.null(private$.parentOptions) || is.null(pb))
                return(pb)
            rootPB <- RProtoBuf_new(jamovi.coms.AnalysisOptions)
            rootPB$hasNames <- TRUE
            prefix <- self$.addonPrefix()
            for (i in seq_along(pb$names)) {
                rootPB$add('names', paste0(prefix, pb$names[[i]]))
                rootPB$add('options', pb$options[[i]])
            }
            rootPB
        },
        .fromRootProtoBuf=function(rootPB) {
            # the options of this addon, from rootPB (see .rootProtoBuf()),
            # named as the addon knows them
            pb <- RProtoBuf_new(jamovi.coms.AnalysisOptions)
            pb$hasNames <- TRUE
            prefix <- self$.addonPrefix()
            for (i in seq_along(rootPB$names)) {
                name <- rootPB$names[[i]]
                if (startsWith(name, prefix)) {
                    pb$add('names', substring(name, nchar(prefix) + 1))
                    pb$add('options', rootPB$options[[i]])
                }
            }
            pb
        },
        .removeOption=function(name) {
            private$.options[[name]] <- NULL
            private$.env[[name]] <- NULL

            jamovi.coms.AnalysisOption.Other <- get('jamovi.coms.AnalysisOption.Other')

            # we signal that a results option has been cleared by sending it as NONE
            for (i in seq_along(private$.pb$names)) {
                if (name == private$.pb$names[[i]]) {
                    private$.pb$options[[i]]$o <- jamovi.coms.AnalysisOption.Other$`NONE`
                    break()
                }
            }
        },
        levels=function(x) {
            if (is.null(x))
                return(NULL)
            data <- self[['.getData']]()
            base::levels(data[[x]])
        },
        read=function(raw) {
            initProtoBuf()
            self$fromProtoBuf(jamovi.coms.AnalysisOptions$read(raw))
        },
        asProtoBuf=function() {
            private$.pb
        },
        fromProtoBuf=function(pb) {

            private$.pb <- pb

            for (i in seq_along(pb$names)) {
                name <- pb$names[[i]]
                optionPB <- pb$options[[i]]
                value <- parseOptionPB(optionPB)

                if (name == 'data') {
                    next()
                } else if (name == '.ppi') {
                    private$.ppi <- value
                } else if (name == 'theme') {
                    private$.theme <- value
                } else if (name == 'palette') {
                    private$.palette <- value
                } else if (name == 'decSymbol') {
                    private$.decSymbol <- value
                } else if (name == '.lang') {
                    private$.lang <- value
                } else if (name == '.addonsSkipped') {
                    private$.skippedAddons <- value
                } else if (name %in% names(private$.options)) {
                    option <- private$.options[[name]]
                    option$value <- value
                    private$.env[[name]] <- option$value
                } else {
                    # intended for results options
                    option <- Option$new(name, value)
                    self$.addOption(option)
                }
            }
        },
        compProtoBuf=function(pb) {

            # pb contains the old options, here we computed what has changed

            # new options showing up
            added <- setdiff(names(private$.options), pb$names)

            changes <- added

            for (i in seq_along(pb$names)) {
                name <- pb$names[[i]]
                optionPB <- pb$options[[i]]

                if (name == 'theme') {
                    if ( ! identical(self$theme, parseOptionPB(optionPB)))
                         changes <- c(changes, 'theme')
                    next()
                }

                if (name == 'palette') {
                    if ( ! identical(self$palette, parseOptionPB(optionPB)))
                        changes <- c(changes, 'palette')
                    next()
                }

                if (name == 'decSymbol') {
                    if ( ! identical(self$decSymbol, parseOptionPB(optionPB)))
                        changes <- c(changes, 'decSymbol')
                    next()
                }

                if (name == '.lang') {
                    if ( ! identical(private$.lang, parseOptionPB(optionPB)))
                        changes <- c(changes, '.lang')
                    next()
                }

                if ( ! name %in% names(private$.options))
                    next()

                value <- parseOptionPB(optionPB)
                option <- private$.options[[name]]
                currentValue <- option$value

                if (inherits(option, 'OptionAction')) {
                    # if an OptionAction is TRUE, then we want that to trigger clearWiths
                    # if it's FALSE, we don't want to trigger clearWiths
                    # so we hack the old value to be a FALSE
                    oldValue <- FALSE
                } else {
                    clone <- option$clone(deep=TRUE)
                    clone$value <- value
                    oldValue <- clone$value
                }

                if ( ! identical(currentValue, oldValue))
                    changes <- c(changes, name)
            }
            changes
        },
        fromJSON=function(json) {
            private$.json <- json
            opts <- fromJSON(json)
            for (name in names(opts)) {
                value <- opts[[name]]
                private$.options[[name]]$value <- value
                private$.env[[name]] <- value
            }
        })
)


Option <- R6::R6Class(
    "Option",
    private=list(
        .name=NA,
        .title=NA,
        .parent=NA,
        .value=NA,
        .default=NA,
        .check=function(data, checkValues, checkVars, checkData) { },
        deep_clone=function(name, value) {
            value
        }),
    public=list(
        initialize=function(name, value=NULL, ...) {

            private$.parent <- NULL
            private$.name <- name
            private$.title <- name
            self$value <- value

            args <- list(...)
            for (name in names(args)) {
                pname <- paste0('.', name)
                if (any(pname %in% names(private)))
                    private[[pname]] <- args[[name]]
            }
        },
        check=function(checkValues=FALSE, checkVars=FALSE, checkData=FALSE) {
            if ( ! checkValues && ! checkVars && ! checkData)
                checkValues <- checkVars <- checkData <- TRUE
            if ( ! is.null(private$.parent))
                data <- private$.parent$.getData()
            else
                data <- NULL
            private$.check(data, checkValues, checkVars, checkData)
        },
        getBoundValue=function(args) {
            self$value
        },
        .setParent=function(parent) {
            private$.parent <- parent
        },
        .getData=function() {
            private$.parent$.getData()
        }),
    active=list(
        name=function() private$.name,
        default=function() private$.default,
        vars=function() NULL,
        gtg=function() TRUE,
        value=function(value) {
            if (missing(value))
                return(private$.value)
            private$.value <- value
        },
        valueAsSource=function() {
            sourcify(self$value, '    ')
        }))

#' @rdname Options
#' @export
OptionBool <- R6::R6Class(
    "OptionBool",
    inherit=Option,
    public=list(
        initialize=function(name, value=FALSE, ...) {
            super$initialize(name, value, ...)
        }
    ),
    private=list(
        .check=function(data, checkValues, checkVars, checkData) {
            if ( ! checkValues)
                return()
            if (length(private$.value) == 1 &&
                private$.value != FALSE &&
                private$.value != TRUE)
                    reject("Argument '{a}' must be either TRUE or FALSE",
                           code="a_must_be_true_or_false",
                           a=self$name)
        }
    ))


#' @rdname Options
#' @export
OptionAction <- R6::R6Class(
    'OptionAction',
    inherit=OptionBool,
    private=list(
        .action=NA,
        .params=NA,
        # 'openExternal' hands a file the analysis produced to the host: the
        # desktop app opens it with whatever the OS associates with its
        # extension (i.e. a .docx in word), the browser downloads it. the
        # result must carry a filename; the file itself is either at
        # params$fullPath, or wherever res$path says the analysis wrote it,
        # and gets moved into the 'external' subdir of session temp under
        # the filename's extension (so the OS can tell what it is). the
        # subdir is what the server serves from, so nothing else in session
        # temp (i.e. File option uploads) is reachable that way. an 'export'
        # action is the same, except the desktop app asks the user where to
        # save the file rather than opening it
        .normaliseExternal=function(res, params) {
            filename <- res$filename
            if ( ! is.character(filename) || length(filename) != 1 || filename == '')
                stop(sprintf('module developer fail: an %s action result requires a filename', private$.action))
            filename <- basename(filename)
            ext <- tools::file_ext(filename)
            ext <- if (ext == '') '' else paste0('.', ext)

            src <- res$path
            if (is.null(src))
                src <- params$fullPath
            if ( ! file.exists(src))
                stop(sprintf("the action produced no file at '%s'", src))

            dir <- file.path(dirname(params$fullPath), 'external')
            dir.create(dir, showWarnings=FALSE)
            dest <- file.path(dir, paste0(basename(params$fullPath), ext))
            if (normalizePath(src) != normalizePath(dest, mustWork=FALSE)) {
                if ( ! file.rename(src, dest)) {
                    # i.e. across file systems
                    if ( ! file.copy(src, dest, overwrite=TRUE))
                        stop(sprintf("unable to move '%s' into the session temp", src))
                    file.remove(src)
                }
            }

            res$path <- paste0('{{SessionTemp}}/external/', basename(dest))
            res$filename <- filename
            if (is.null(res$title))
                res$title <- filename
            res
        }
    ),
    public=list(
        initialize=function(name, value, action='open', ...) {
            super$initialize(name, value, ...)
            private$.action <- action
            private$.params <- NULL
        },
        .setParams=function(values) {
            private$.params <- values
        },
        perform=function(fun) {
            if ( ! self$value)
                stop('Action is not active')

            options <- private$.parent
            analysis <- options$analysis
            results <- analysis$results

            if (self$name %in% results$itemNames) {
                actionArray <- results$get(self$name)
            } else {
                actionArray <- Array$new(
                    options=options,
                    title='',
                    visible=FALSE,
                    template=Action$new(
                        options=options,
                        name=self$name,
                        action=self$action),
                    name=self$name)
                results$add(actionArray)
            }

            index <- length(actionArray) + 1
            action <- actionArray$addItem(index)
            sessionTemp <- analysis$.getSessionTemp()
            fullPath <- tempfile(tmpdir=sessionTemp)
            filename <- basename(fullPath)
            path <- paste0('{{SessionTemp}}/', filename)

            params <- list(
                path=path,
                fullPath=fullPath
            )

            action$.setParams(params)

            res <- try(fun(action))
            if (inherits(res, 'try-error')) {
                err <- as.character(attr(res, 'condition'))
                action$.setResult(list(
                    status='error',
                    message=err
                ))
            } else if (is.list(res)) {

                if (private$.action %in% c('openExternal', 'export')) {
                    res <- try(private$.normaliseExternal(res, params))
                    if (inherits(res, 'try-error')) {
                        err <- as.character(attr(res, 'condition'))
                        action$.setResult(list(
                            status='error',
                            message=err
                        ))
                        return()
                    }
                    action$.setResult(res)
                    return()
                }

                data <- res$data
                if ( ! is.null(data)) {
                    res2 <- try(
                        jmvReadWrite::write_omv(
                            dtaFrm=data,
                            fleOut=params$fullPath,
                            frcWrt=TRUE,
                            vldExt=FALSE)
                    )
                    if (inherits(res2, 'try-error')) {
                        err <- as.character(attr(res2, 'condition'))
                        action$.setResult(list(
                            status='error',
                            message=err
                        ))
                        return()
                    } else {
                        res$data <- NULL
                        res$path <- params$path
                        res$ext <- 'omv'
                    }
                }

                if (is.null(res$title))
                    res$title <- 'Untitled'

                action$.setResult(res)

            } else {
                action$.setResult(list(
                    status='error',
                    message='module developer fail: action result is not a list'
                ))
            }
        }
    ),
    active=list(
        action=function() private$.action,
        params=function() private$.params
    ))


#' @rdname Options
#' @export
OptionList <- R6::R6Class(
    "OptionList",
    inherit=Option,
    public=list(
        initialize=function(name, value, options, ...) {

            if (length(options) == 0)
                reject("OptionList '{}': at least one option must be provided", name, code=NULL)

            if ('name' %in% names(options[[1]]))
                options <- sapply(options, function(x) x$name)
            else
                options <- unlist(options)


            if (missing(value) || is.null(value))
                value <- options[1]

            super$initialize(name, value, options=options, ...)
        }
    ),
    private=list(
        .options=NA,
        .default=NA,
        .check=function(data, checkValues, checkVars, checkData) {
            if ( ! checkValues)
                return()
            if ( ! (private$.value %in% private$.options)) {
                options <- paste("'", private$.options, "'", collapse=", ", sep="")
                reject("Argument '{a}' must be one of {options}", code="a_must_be_one_of", a=self$name, options=options)
            }
        }
    )
)

#' @rdname Options
#' @export
OptionNMXList <- R6::R6Class(
    "OptionNMXList",
    inherit=Option,
    public=list(
        initialize=function(name, value=character(), options, default=NULL, ...) {

            if (length(options) == 0)
                reject("OptionList '{}': at least one option must be provided", name, code=NULL)

            default <- unlist(default)

            if ('name' %in% names(options[[1]]))
                options <- sapply(options, function(x) x$name)
            options <- unlist(options)

            super$initialize(name, value=value, options=options, default=default, ...)
        }
    ),
    active=list(
        value=function(v) {
            if (missing(v))
                return(private$.value)
            private$.value <- unlist(v)
        }
    ),
    private=list(
        .options=character(),
        .default=character(),
        .check=function(data, checkValues, checkVars, checkData) {
            if ( ! checkValues)
                return()
            badValues <- private$.value[ ! (private$.value %in% private$.options)]
            if (length(badValues) > 0) {
                options <- paste0("'", private$.options, "'", collapse=', ')
                reject("Argument '{a}' may only contain {options}", code="a_must_be_one_of", a=self$name, options=options)
            }
        })
)

#' @rdname Options
#' @export
OptionVariables <- R6::R6Class(
    "OptionVariables",
    inherit=Option,
    active=list(
        vars=function() private$.value,
        value=function(value) {
            if (missing(value))
                return(private$.value)
            private$.value <- unlist(value)
        },
        valueAsSource=function() {
            value <- self$value
            if (length(value) == 1)
                return(value)
            middle <- paste0(self$value, collapse=', ')
            paste0('vars(', middle, ')')
        },
        gtg=function() {
            ! (private$.required && length(private$.value) == 0)
        }),
    private=list(
        .rejectInf=TRUE,
        .rejectMissing=FALSE,
        .rejectUnusedLevels=FALSE,
        .required=FALSE,
        .permitted=list(
            'numeric',
            'factor'),
        .check=function(data, checkValues, checkVars, checkData) {

            value <- private$.value

            if (checkValues) {

                if (length(value) == 0)
                    return()

                if (is.character(value) == FALSE && is.list(value) == FALSE)
                    reject("Argument '{a}' is not valid", code="a_is_not_a_string", a=self$name)
            }

            if (checkVars) {

                notInDataset <- value[ ! (value %in% names(data))]
                if (length(notInDataset) == 1) {

                    reject("Argument '{a}' contains '{b}' which is not present in the dataset", code="a_is_not_in_b", a=self$name, b=notInDataset)

                } else if (length(notInDataset) > 1) {

                    b <- paste(paste0("'", notInDataset, "'"), collapse=", ")
                    reject("Argument '{a}' contains {b} which are not present in the dataset", code="a_are_not_in_b", a=self$name, b=b)
                }
            }

            if (checkData) {

                if ( ! 'factor' %in% private$.permitted && ! 'id' %in% private$.permitted && ! 'nominaltext' %in% private$.permitted) {
                    for (columnName in value) {
                        column <- data[[columnName]]
                        if ( ! canBeNumeric(column))
                            reject("Argument '{a}' requires a numeric variable ('{b}' is not valid)", a=self$name, b=columnName)
                    }
                }

                # if ( ! 'numeric' %in% private$.permitted && ! 'continuous' %in% private$.permitted) {
                #     for (columnName in value) {
                #         column <- data[[columnName]]
                #         if ( ! is.numeric(column))
                #             reject("Argument '{a}' requires a factor or factor-like object ('{b}' is not valid)", a=self$name, b=columnName)
                #     }
                # }

                if ( ! 'id' %in% private$.permitted) {
                    for (columnName in value) {
                        column <- data[[columnName]]
                        if (identical(attr(column, 'jmv-id'), TRUE))
                            reject("Argument '{a}' does not permit ID variables ('{b}' is not valid)", a=self$name, b=columnName)
                    }
                }

                if (private$.rejectInf) {  # Infs rejected by default

                    for (columnName in value) {

                        column <- data[[columnName]]
                        if (any(is.infinite(column)))
                            reject("Argument '{a}' specifies column '{b}' which contains (and must not) infinite values", code="b_contains_infinite_values", a=self$name, b=columnName)
                    }
                }

                if (private$.rejectMissing) {  # missings not rejected by default

                    for (columnName in value) {

                        column <- data[[columnName]]
                        if (any(is.na(column)))
                            reject("Argument '{a}' specifies column '{b}' which contains (and must not) missing values (NAs)", code="b_contains_missing_values", a=self$name, b=columnName)
                    }
                }

                if (private$.rejectUnusedLevels) {

                    for (columnName in value) {
                        column <- data[[columnName]]
                        if (is.factor(column) && identical(attr(column, 'jmv-unused-levels'), TRUE))
                            reject(
                                "Column '{a}' contains (and must not) unused levels",
                                code="b_contains_unused_levels",
                                a=columnName)
                    }
                }
            }

        }))

#' @rdname Options
#' @export
OptionTerm <- R6::R6Class(
    "OptionVariables",
    inherit=OptionVariables
)

#' @rdname Options
#' @export
OptionVariable <- R6::R6Class(
    "OptionVariable",
    inherit=OptionString,
    private=list(
        .rejectUnusedLevels=FALSE,
        .rejectInf=FALSE,
        .rejectMissing=FALSE,
        .required=FALSE,
        .permitted=list(
            'numeric',
            'factor'),
        .check=function(data, checkValues, checkVars, checkData) {

            columnName <- private$.value

            if (is.null(columnName))
                return()

            if (checkValues) {
                if (length(columnName) > 1)
                    reject("Argument '{a}' requires a single variable name", code="too_many_variables_specified", a=self$name)
                if ( ! is.character(columnName))
                    reject("Argument '{a}' is not valid", code="a_is_not_a_string", a=self$name)
            }

            if (checkVars) {
                if ( ! columnName %in% names(data))
                    reject("Argument '{a}' contains '{b}' which is not present in the dataset", code="a_is_not_in_b", a=self$name, b=columnName)
            }

            if (checkData) {

                column <- data[[columnName]]

                if ( ! 'factor' %in% private$.permitted && ! 'nominaltext' %in% private$.permitted && ! canBeNumeric(column))
                    reject("Argument '{a}' requires a numeric variable ('{b}' is not valid)", a=self$name, b=columnName)

                # if ( ! 'numeric' %in% private$.permitted && ! 'continuous' %in% private$.permitted && is.numeric(column))
                #     reject("Argument '{a}' requires a factor or factor-like object ('{b}' is not valid)", a=self$name, b=columnName)

                if ( ! 'id' %in% private$.permitted && identical(attr(column, 'jmv-id'), TRUE))
                    reject("Argument '{a}' does not permit ID variables ('{b}' is not valid)", a=self$name, b=columnName)

                if (private$.rejectInf) {  # Infs rejected by default
                    if (any(is.infinite(column)))
                        reject("Argument '{a}' specifies column '{b}' which contains (and must not) infinite values", code="b_contains_infinite_values", a=self$name, b=columnName)
                }

                if (private$.rejectMissing) {  # missings not rejected by default
                    if (any(is.na(column)))
                        reject("Argument '{a}' specifies column '{b}' which contains (and must not) missing values (NAs)", code="b_contains_missing_values", a=self$name, b=columnName)
                }

                if (private$.rejectUnusedLevels) {
                    if (is.factor(column) && identical(attr(column, 'jmv-unused-levels'), TRUE))
                        reject(
                            "Column '{a}' contains (and must not) unused levels",
                            code="b_contains_unused_levels",
                            a=columnName)
                }
            }

        }),
    active=list(
        vars=function() private$.value,
        gtg=function() {
            ! (private$.required && is.null(private$.value))
        },
        valueAsSource=function() {
            self$value
        }))

#' @rdname Options
#' @export
OptionOutput <- R6::R6Class(
    "OptionOutput",
    inherit=Option,
    active=list(
        value=function(v) {
            if ( ! missing(v)) {
                private$.value <- v
                invisible(self)
            } else {
                isTRUE(private$.value$value)
            }
        },
        synced=function() {
            private$.value$synced
        },
        valueAsSource=function() {
            ''
        }
    ))

#' @rdname Options
#' @export
OptionTerms <- R6::R6Class(
    "OptionTerms",
    inherit=OptionArray,
    public=list(
        initialize=function(name, value, ...) {
            super$initialize(name, value, OptionVariables$new('term', NULL), ...)
        }
    ),
    active=list(
        valueAsSource=function() {
            if (length(private$.elements) < 1)
                return('')
            return (composeFormula(self$value))
        }
    )
)

#' @rdname Options
#' @export
OptionInteger <- R6::R6Class(
    "OptionInteger",
    inherit=Option,
    private=list(
        .min=-Inf,
        .max=Inf,
        .default=0,
        .check=function(data, checkValues, checkVars, checkData) {
            if ( ! checkValues)
                return()
            value <- self$value
            if (value > private$.max || value < private$.min)
                reject('{title} must be between {min} and {max} (is {value})', title=private$.title, min=private$.min, max=private$.max, value=value)
            else if ( ! value %% 1==0)
                reject('{title} must be an integer value (is {value})', title=private$.title, value=value)
        }
    ))

#' @rdname Options
#' @export
OptionNumber <- R6::R6Class(
    "OptionNumber",
    inherit=Option,
    private=list(
        .min=-Inf,
        .max=Inf,
        .default=0,
        .check=function(data, checkValues, checkVars, checkData) {
            if ( ! checkValues)
                return()
            value <- self$value
            if (value > private$.max || value < private$.min)
                reject('{title} must be between {min} and {max} (is {value})', title=private$.title, min=private$.min, max=private$.max, value=value)
        }
    ),
    public=list(
        initialize=function(name, value=0, ...) {
            super$initialize(name, value, ...)
        }
    ))

#' @rdname Options
#' @export
OptionString <- R6::R6Class(
    "OptionString",
    inherit=Option)

#' @rdname Options
#' @export
OptionLevel <- R6::R6Class(
    "OptionString",
    inherit=Option)

# normalises a colour to '#rrggbb', or returns NULL if it isn't an opaque
# colour. accepts anything R does ('steelblue', '#4682B4', ...), as well as
# '#rgb' and hex codes without the leading '#'
normaliseColor <- function(value) {
    if ( ! is.character(value) || length(value) != 1 || is.na(value))
        return(NULL)
    value <- trimws(value)
    if (grepl('^#?[0-9a-fA-F]{3}$', value)) {
        digits <- strsplit(sub('^#', '', value), '')[[1]]
        value <- paste0('#', paste0(rep(digits, each=2), collapse=''))
    }
    else if (grepl('^[0-9a-fA-F]{6}$', value)) {
        value <- paste0('#', value)
    }
    else if (grepl('^[0-9]*$', value)) {
        return(NULL)  # col2rgb() would treat these as palette indices
    }
    rgb <- tryCatch(grDevices::col2rgb(value, alpha=TRUE), error=function(e) NULL)
    if (is.null(rgb) || rgb[4] != 255)
        return(NULL)
    tolower(grDevices::rgb(rgb[1], rgb[2], rgb[3], maxColorValue=255))
}

#' @rdname Options
#' @export
OptionColor <- R6::R6Class(
    "OptionColor",
    inherit=Option,
    private=list(
        .default='#000000',
        .check=function(data, checkValues, checkVars, checkData) {
            if ( ! checkValues)
                return()
            if (is.null(normaliseColor(private$.value)))
                reject("Argument '{a}' must be a colour, such as '#3e6da9' or 'steelblue'",
                       code="a_must_be_a_colour",
                       a=self$name)
        }
    ),
    public=list(
        initialize=function(name, value='#000000', ...) {
            super$initialize(name, value, ...)
        }
    ),
    active=list(
        # the value is always a '#rrggbb' hex code; a value which isn't a
        # colour is retained as is, so check() can reject it
        value=function(value) {
            if (missing(value))
                return(private$.value)
            color <- normaliseColor(value)
            private$.value <- if (is.null(color)) value else color
        }
    ))

#' @rdname Options
#' @export
OptionFile <- R6::R6Class(
    "OptionFile",
    inherit=Option,
    private=list(
        .multiple=FALSE,
        .extensions=NULL,
        # the raw value of a file is list(id=, filename=) as it arrives over
        # the wire -- id names the file in the session temp dir, and is NULL
        # if the file isn't available (restored from an .omv that didn't
        # carry it, say) -- or list(path=, filename=) when given a path from
        # plain R. either way, what module code sees is list(path=, filename=)
        .normalise=function(file) {
            if (is.null(file))
                return(NULL)
            if (is.character(file))
                return(list(path=file, filename=basename(file)))
            if ( ! is.list(file))
                reject("Argument '{a}' must be a file path, or a list with 'path' and 'filename'",
                       code="a_must_be_a_file",
                       a=self$name)
            filename <- file$filename
            if (is.null(filename))
                filename <- if (is.null(file$path)) '' else basename(file$path)
            if ( ! is.null(file$path))
                return(list(path=file$path, filename=filename))
            id <- file$id
            if ( ! private$.isId(id))
                id <- NULL
            list(id=id, filename=filename)
        },
        # an id is the hex sha-256 of the content plus an extension. it comes
        # from the client, so it's only ever joined to the session temp dir
        # once it's been checked to look like one
        .isId=function(id) {
            is.character(id) && length(id) == 1 && ! is.na(id) &&
                grepl('^[0-9a-f]{64}(\\.[A-Za-z0-9]{1,16})?$', id)
        },
        .resolve=function(file) {
            path <- file$path
            if (is.null(path) && ! is.null(file$id)) {
                parent <- private$.parent
                analysis <- if (is.null(parent)) NULL else parent$analysis
                if ( ! is.null(analysis))
                    path <- file.path(analysis$.getSessionTemp(), file$id)
            }
            list(path=path, filename=file$filename)
        },
        .check=function(data, checkValues, checkVars, checkData) {
            if ( ! checkValues)
                return()
            files <- self$value
            if ( ! private$.multiple)
                files <- list(files)
            for (file in files) {
                if (is.null(file))
                    next()
                if (is.null(file$path) || ! file.exists(file$path))
                    reject("The file '{filename}' needs to be re-selected",
                           code="file_needs_reselecting",
                           filename=file$filename)
            }
        }),
    public=list(
        initialize=function(name, value=NULL, multiple=FALSE, extensions=NULL, ...) {
            private$.multiple <- multiple
            private$.extensions <- extensions
            super$initialize(name, value, ...)
        }),
    active=list(
        multiple=function() private$.multiple,
        extensions=function() private$.extensions,
        value=function(value) {
            if (missing(value)) {
                raw <- private$.value
                if (private$.multiple) {
                    if (is.null(raw))
                        return(list())
                    return(lapply(raw, private$.resolve))
                }
                if (is.null(raw))
                    return(NULL)
                return(private$.resolve(raw))
            }
            # over the wire the value is always an (unnamed) list of files,
            # each a named list(id=, filename=), regardless of multiple. from
            # R we also accept a path (or paths), or a single named list.
            if (is.null(value))
                files <- list()
            else if (is.character(value))
                files <- lapply(value, private$.normalise)
            else if (is.list(value) && ! is.null(names(value)))
                files <- list(private$.normalise(value))
            else
                files <- lapply(value, private$.normalise)

            if (private$.multiple) {
                private$.value <- files
            } else {
                if (length(files) > 1)
                    reject("Argument '{a}' must be a single file",
                           code="a_must_be_a_single_file",
                           a=self$name)
                private$.value <- if (length(files) == 0) NULL else files[[1]]
            }
        },
        valueAsSource=function() {
            # the filenames, not where the files are -- a session temp path
            # means nothing outside the session, but a name is something the
            # user can satisfy by putting the file in the working directory
            files <- self$value
            if ( ! private$.multiple)
                files <- list(files)
            filenames <- unlist(lapply(files, function(file) file$filename))
            if (is.null(filenames))
                return('NULL')
            sourcify(filenames, '    ')
        }))

#' @rdname Options
#' @export
OptionGroup <- R6::R6Class(
    "OptionGroup",
    inherit=Option,
    public=list(
        initialize=function(name, value, elements, ...) {
            private$.elements <- list()
            for (element in elements) {
                element$.setParent(self)
                private$.elements[[element$name]] <- element
            }
            super$initialize(name, value, ...)
        }
    ),
    active=list(
        value=function(value) {
            if (missing(value)) {
                value <- list()
                for (o in private$.elements)
                    value[o$name] <- list(o$value)
                return(value)
            }
            for (name in names(value))
                private$.elements[[name]]$value <- value[[name]]
        }, vars=function() {
            vars <- list()
            for (element in private$.elements)
                vars <- c(vars, element$vars)
            unique(vars)
        }),
    private=list(
        .elements=NA,
        .check=function(data, checkValues, checkVars, checkData) {
            for (option in private$.elements)
                option$check(checkValues, checkVars, checkData)
        },
        deep_clone=function(name, value) {

            if (name == '.elements') {
                elements <- list()
                for (name in names(value)) {
                    element <- value[[name]]$clone(deep=TRUE)
                    element$.setParent(self)
                    elements[[name]] <- element
                }
                return(elements)
            }

            value
        }
    )
)

#' @rdname Options
#' @export
OptionPair <- R6::R6Class(
    "OptionPair",
    inherit=OptionGroup,
    public=list(
        initialize=function(name, value, permitted=NULL, suggested=NULL, ...) {
            super$initialize(name, value, elements=list(
                OptionVariable$new(
                    "i1",
                    NULL,
                    suggested=suggested,
                    permitted=permitted),
                OptionVariable$new(
                    "i2",
                    NULL,
                    suggested=suggested,
                    permitted=permitted)))
        }))

#' @rdname Options
#' @export
OptionSort <- R6::R6Class(
    "OptionSort",
    inherit=OptionGroup,
    public=list(
        initialize=function(name, value, ...) {
            super$initialize(
                name,
                value,
                elements=list(
                    OptionString$new(
                        'sortBy',
                        ''),
                    OptionBool$new(
                        'sortDesc',
                        FALSE)),
                ...)
        }
    )
)

#' @rdname Options
#' @export
OptionArray <- R6::R6Class(
    "OptionArray",
    inherit=Option,
    public=list(
        initialize=function(name, value, template, ...) {
            template$.setParent(self)
            private$.template <- template
            private$.elements <- list()
            super$initialize(name, value, ...)
        }),
    active=list(
        value=function(values) {
            if (missing(values)) {
                if (private$.isNull)
                    return(NULL)
                values <- list()
                for (o in private$.elements)
                    values[length(values)+1] <- list(o$value)
                if ('OptionString' %in% class(private$.template) ||
                    'OptionInt' %in% class(private$.template) ||
                    'OptionNumber' %in% class(private$.template))
                    values <- unlist(values)
                return(values)
            }
            private$.elements <- list()
            if (is.null(values)) {
                private$.isNull <- TRUE
            } else {
                private$.isNull <- FALSE
                for (value in values) {
                    clone <- private$.template$clone(deep=TRUE)
                    clone$value <- value
                    private$.elements[[length(private$.elements)+1]] <- clone
                }
            }
        },
        vars=function() {
            vars <- list()
            for (element in private$.elements)
                vars <- c(vars, element$vars)
            unique(vars)
        },
        valueAsSource=function() {
            if ('OptionVariables' %in% class(private$.template)) {
                if (length(private$.elements) < 1)
                    return('')
                value <- self$value
                if (length(value) == 1 && is.null(value[[1]]))
                    return('')
                value <- value[ ! sapply(value, is.null)]
                return (composeFormula(value))
            }

            # if ('OptionTerms' %in% class(private$.template)) {
            #     if (length(private$.elements) < 1)
            #         return('')
            #     value <- self$value
            #     if (length(value) == 1 && is.null(value[[1]]))
            #         return('')
            #     value <- value[ ! sapply(value, is.null)]
            #     value <- sapply(value, function(x) composeFormula(x))
            #     middle <- paste0(value, collapse=',\n    ')
            #     print(middle)
            #     return (paste0('list(\n    ', middle, ')'))
            # }

            super$valueAsSource
        }),
    private=list(
        .template=NA,
        .elements=NA,
        .isNull=TRUE,
        .check=function(data, checkValues, checkVars, checkData) { },
        deep_clone=function(name, value) {

            if (name == '.elements') {
                elements <- list()
                for (i in seq_along(value)) {
                    v <- value[[i]]
                    element <- v$clone(deep=TRUE)
                    element$.setParent(self)
                    elements[[i]] <- element
                }
                return(elements)
            }

            value
        }
    ))

#' @rdname Options
#' @export
OptionPairs <- R6::R6Class(
    "OptionPairs",
    inherit=OptionArray,
    public=list(
        initialize=function(name, value, permitted=NULL, suggested=NULL, ...) {
            super$initialize(name, value, template=OptionGroup$new(
                "pairs",
                NULL,
                elements=list(
                    OptionVariable$new(
                        "i1",
                        NULL,
                        suggested=suggested,
                        permitted=permitted),
                    OptionVariable$new(
                        "i2",
                        NULL,
                        suggested=suggested,
                        permitted=permitted))),
                ...)
        }))

parseOptionPB <- function(pb) {

    if (pb$has('i'))
        value <- pb$i
    else if (pb$has('d'))
        value <- pb$d
    else if (pb$has('s'))
        value <- pb$s
    else if (pb$has('o')) {

        # this isn't necessary, but without it the R linter complains :/
        jamovi.coms.AnalysisOption.Other <- get('jamovi.coms.AnalysisOption.Other')

        if (pb$o == jamovi.coms.AnalysisOption.Other$`TRUE`)
            value <- TRUE
        else if (pb$o == jamovi.coms.AnalysisOption.Other$`FALSE`)
            value <- FALSE
        else
            value <- NULL
    }
    else if (pb$has('c')) {
        value <- list()
        for (i in seq_along(pb$c$options))
            value[i] <- list(parseOptionPB(pb$c$options[[i]])) # funny syntax can handle NULL
        if (pb$c$hasNames)
            names(value) <- pb$c$names
    }
    else
        value <- NULL

    value
}

#' @export
`$.Options` <- function(x, name) {
    if ( ! exists(name, envir = x)) {
        stop("options$", name, " does not exist", call.=FALSE)
    }
    x[[name]]
}
