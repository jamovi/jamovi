
context('output')

# an output with a column for each of vars, all of which the client has
# received. itemKeys, if given, are used in place of vars as the keys
createOutput <- function(vars=c('a', 'b', 'c'), itemKeys=NULL) {
    options <- Options$new()
    options$.addOption(OptionVariables$new('vars', vars))
    options$.addOption(OptionOutput$new('resids', list(
        value=TRUE,
        synced=vapply(`if`(is.null(itemKeys), vars, itemKeys), toJSON, '', USE.NAMES=FALSE))))
    output <- Output$new(
        options=options,
        name='resids',
        items='(vars)',
        clearWith='other')
    if ( ! is.null(itemKeys)) {
        n <- length(itemKeys)
        output$set(itemKeys, rep('', n), rep('', n), rep('continuous', n))
    }
    output
}

# what's restored for an output, where the columns were all filled
savedOutput <- function(output, columns=TRUE) {
    initProtoBuf()
    outputsPB <- RProtoBuf_new(jamovi.coms.ResultsOutputs)
    if (columns) {
        for (name in output$.__enclos_env__$private$.names)
            outputsPB$add('outputs', RProtoBuf_new(jamovi.coms.ResultsOutput, name=name, stale=FALSE))
    }
    RProtoBuf_new(jamovi.coms.ResultsElement, name='resids', outputs=outputsPB)
}

test_that('titles and descriptions can be set by key and by index', {

    metadata <- function(output) {
        outputs <- output$asProtoBuf()$outputs$outputs
        list(
            titles=vapply(outputs, function(x) x$title, ''),
            descriptions=vapply(outputs, function(x) x$description, ''))
    }

    initProtoBuf()
    output <- createOutput()
    output$set(
        keys=c('a', 'b', 'c'),
        titles=c('A', 'B', 'C'),
        descriptions=c('dA', 'dB', 'dC'),
        measureTypes=rep('continuous', 3))

    output$setTitle('B2', key='b')
    output$setDescription('dB2', key='b')
    expect_equal(metadata(output), list(
        titles=c('A', 'B2', 'C'), descriptions=c('dA', 'dB2', 'dC')))

    output$setTitle('C2', index=3)
    output$setDescription('dC2', index=3)
    expect_equal(metadata(output), list(
        titles=c('A', 'B2', 'C2'), descriptions=c('dA', 'dB2', 'dC2')))

    # the first, if neither is given
    output$setTitle('A2')
    output$setDescription('dA2')
    expected <- list(
        titles=c('A2', 'B2', 'C2'), descriptions=c('dA2', 'dB2', 'dC2'))
    expect_equal(metadata(output), expected)

    # keys which don't exist are ignored
    output$setTitle('X', key='x')
    output$setDescription('dX', key='x')
    expect_equal(metadata(output), expected)
})

test_that('only the columns of the variables changed need filling again', {

    filled <- function(output)
        vapply(c('a', 'b', 'c'), function(key) output$isFilled(key), TRUE, USE.NAMES=FALSE)

    output <- createOutput()
    output$fromProtoBuf(savedOutput(output), character(), character())
    expect_equal(filled(output), c(TRUE, TRUE, TRUE))

    output <- createOutput()
    output$fromProtoBuf(savedOutput(output), character(), 'a')
    expect_equal(filled(output), c(FALSE, TRUE, TRUE))

    output <- createOutput()
    output$fromProtoBuf(savedOutput(output), character(), c('a', 'b'))
    expect_equal(filled(output), c(FALSE, FALSE, TRUE))

    # a variable which isn't one of the output's
    output <- createOutput()
    output$fromProtoBuf(savedOutput(output), character(), 'z')
    expect_equal(filled(output), c(TRUE, TRUE, TRUE))
})

test_that('columns with several variables in their key need filling again', {
    keys <- list(c('a', 'b'), c('b', 'c'))
    output <- createOutput(itemKeys=keys)
    output$fromProtoBuf(savedOutput(output), character(), 'a')
    expect_false(output$isFilled(keys[[1]]))
    expect_true(output$isFilled(keys[[2]]))
})

test_that('an output without saved columns can be restored', {
    output <- createOutput()
    saved <- savedOutput(output, columns=FALSE)
    expect_error(output$fromProtoBuf(saved, character(), 'a'), NA)
    expect_false(output$isFilled())
})
