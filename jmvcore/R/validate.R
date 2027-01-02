
#' Secure formula validation using allowlist approach
#' Prevents code injection while allowing legitimate statistical formulas
#'
#' @param fmla A formula object, call, expression or string to validate.
#' @param additional_allowed_functions Optional character vector of extra
#'   function names to permit for this validation call.
#'
#' @return Invisibly returns `NULL`. Throws an error if the formula contains
#'   security violations.
#' @export
#'
#' @examples
#' # Safe usage:
#' validateSafeFormula(y ~ x + z)
#' validateSafeFormula(y ~ I(x^2) + log(z))
#'
#' \dontrun{
#' # Blocks dangerous code (throws an error):
#' validateSafeFormula(y ~ I(system('whoami')))
#' }
validateSafeFormula <- function(fmla, additional_allowed_functions = NULL) {

  # Allowlist of safe functions
  allowed_functions <- c(
    # Mathematical functions
    "log", "log2", "log10", "log1p",
    "exp", "expm1",
    "sqrt", "abs", "sign",
    "sin", "cos", "tan", "asin", "acos", "atan", "atan2",
    "floor", "ceiling", "round", "trunc",
    # Statistical functions
    "mean", "sd", "var", "median", "min", "max", "sum", "length",
    "rank",
    # Distribution functions
    "dnorm", "pnorm", "qnorm", "dlogis", "plogis", "qlogis",
    # Transformation functions
    "scale", "poly", "ns", "bs", "I", "cbind", "rbind", "c", "rep",
    # Type coercions (common inline in formulas)
    "as.numeric", "as.integer", "as.factor", "as.character",
    # Categorical helpers
    "factor", "ordered", "cut",
    # Common formula helpers
    "offset", "relevel", "interaction", "pmin", "pmax",
    "ifelse",
    # Base aov() error strata
    "Error",
    # Survival analysis terms (survival, prodlim)
    "Surv", "strata", "cluster", "frailty", "tt", "pspline", "Hist", "Event",
    # GAM smooth terms (mgcv)
    "s", "te", "ti", "t2",
    # Splines (rms / Hmisc)
    "rcs", "lsp",
    # Mixed-effects structures (nlme)
    "pdSymm", "pdDiag",
    # IRT / LCA item terms
    "item"
  )

  # Operators, which are calls too. Assignment isn't among them
  allowed_operators <- c(
    "~", "+", "-", "*", "/", "^", ":", "|", "||", "&", "&&", "!", "(",
    "==", "!=", "<", ">", "<=", ">=",
    "%in%", "%%", "%/%", "%*%", "%o%",
    "[", "[[", "$", "@", "::", ":::"
  )

  if (!is.null(additional_allowed_functions)) {
    if (!is.character(additional_allowed_functions)) {
      stop("`additional_allowed_functions` must be a character vector.",
           call. = FALSE)
    }

    valid_names <- grepl("\\.?[a-zA-Z_][a-zA-Z0-9_.]*$",
                         additional_allowed_functions)
    if (any(!valid_names)) {
      stop("`additional_allowed_functions` contains invalid function names.",
           call. = FALSE)
    }

    allowed_functions <- unique(c(allowed_functions, additional_allowed_functions))
  }

  exprs <- if (is.character(fmla)) as.list(str2expression(fmla))
           else if (is.expression(fmla)) as.list(fmla)
           else list(fmla)
  in_i <- rep(FALSE, length(exprs))

  # Work through the parsed formula, rather than its text, so that names and
  # strings are never mistaken for calls, or calls for anything else. This uses
  # a stack, as long formulas are nested too deeply for recursion.
  while (length(exprs) > 0) {

    n <- length(exprs)
    expr <- exprs[[n]]
    inside_i <- in_i[n]
    exprs <- exprs[-n]
    in_i <- in_i[-n]

    if (inside_i && is.character(expr))
      .stop_unsafe_i()

    if (!is.call(expr))
      next

    func <- expr[[1]]

    # pkg::name() is held to the same list as name()
    if (is.call(func) && length(func) == 3 &&
        (identical(func[[1]], quote(`::`)) || identical(func[[1]], quote(`:::`))))
      func <- func[[3]]

    if (!is.symbol(func) && !is.character(func))
      stop("Security violation: Only named functions can be called in formulas.",
           call. = FALSE)

    func <- as.character(func)

    if (func %in% allowed_operators) {
      if (inside_i && func %in% c("$", "@", ":", "::", ":::"))
        .stop_unsafe_i()
    } else if (!func %in% allowed_functions) {
      stop("Security violation: Unsafe function '", func,
           "'. Only mathematical and safe statistical functions allowed.",
           call. = FALSE)
    }

    # empty arguments, as in x[, 1], have nothing to check
    args <- as.list(expr)[-1]
    args <- args[!vapply(args, identical, FALSE, quote(expr = ))]

    exprs <- c(exprs, unname(args))
    in_i <- c(in_i, rep(inside_i || func == "I", length(args)))
  }

  invisible(NULL)
}

#' I() is for arithmetic on variables, so takes no strings, slot, list or
#' namespace access
#' @noRd
.stop_unsafe_i <- function() {
  stop("Security violation: Unsafe characters in I() expression", call. = FALSE)
}

#' Convert and validate an object as a formula
#'
#' Accepts formula-like input, converts it with [stats::as.formula()],
#' validates it using [validateSafeFormula()], and returns the formula.
#'
#' @param object A formula-like object (typically a character string or formula).
#' @param env The environment to use when parsing character formulas.
#' @param additional_allowed_functions Optional character vector of extra
#'   function names to permit for this conversion and validation call.
#'
#' @note Available from jamovi 2.7.27.
#'
#' @return A validated formula object.
#' @export
asFormula <- function(object,
                      env = parent.frame(),
                      additional_allowed_functions = NULL) {

  # The engine in jamovi replaces the formula() methods that as.formula() uses
  # with ones that validate. Retrieve the non-validating equivalent stored in
  # options during engine initialisation, falling back to stats::as.formula
  # outside jamovi.
  stats_as_formula <- getOption(".__jmv.original_as.formula",
                                default = stats::as.formula)

  # Validate strings and calls before conversion, because formula() can
  # evaluate them
  exprs <- if (is.character(object)) str2expression(object)
           else if (is.call(object)) list(object)
  for (expr in exprs)
    validateSafeFormula(
      expr,
      additional_allowed_functions = additional_allowed_functions)

  fmla <- stats_as_formula(object, env)
  validateSafeFormula(
    fmla,
    additional_allowed_functions = additional_allowed_functions)
  fmla
}
